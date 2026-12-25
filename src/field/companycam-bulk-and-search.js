// src/field/companycam-bulk-and-search.js
// CompanyCam Upgrade Wave 4: High-speed multi-photo bulk triage (tag, stage, move-to-job, pair)
// with strict workspace/project isolation + multi-facet cross-job photo feed search.
// Node 22 ESM, zero external deps.

export const PHOTO_STAGES = Object.freeze(['before', 'during', 'after', 'damage', 'closeup', 'other']);
export const BULK_ACTIONS = Object.freeze(['tag', 'untag', 'set_stage', 'move_to_job', 'archive']);

export function validateBulkPhotoAction({
  action,
  photoIds,
  workspaceId,
  projectId,
  payload = {},
  maxBatch = 100,
} = {}) {
  const wid = Number(workspaceId);
  const pid = Number(projectId);
  if (!Number.isInteger(wid) || wid <= 0 || !Number.isInteger(pid) || pid <= 0) {
    return { ok: false, status: 403, error: 'Authenticated workspaceId and projectId are required' };
  }
  const cleanAction = String(action || '').trim().toLowerCase();
  if (!BULK_ACTIONS.includes(cleanAction)) {
    return { ok: false, status: 400, error: `Unsupported bulk photo action: "${cleanAction}"` };
  }
  if (!Array.isArray(photoIds) || photoIds.length === 0) {
    return { ok: false, status: 400, error: 'Select at least one photo for bulk action' };
  }
  const uniqueIds = [...new Set(photoIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0))];
  if (uniqueIds.length === 0) {
    return { ok: false, status: 400, error: 'No valid photo IDs supplied' };
  }
  if (uniqueIds.length > maxBatch) {
    return { ok: false, status: 413, error: `Bulk selection exceeds max limit (${maxBatch} photos per batch)` };
  }

  const normalizedPayload = {};
  if (cleanAction === 'tag' || cleanAction === 'untag') {
    const rawTags = Array.isArray(payload.tags) ? payload.tags : typeof payload.tag === 'string' ? [payload.tag] : [];
    const cleanTags = [...new Set(rawTags.map((t) => String(t || '').trim().toLowerCase().replace(/[^a-z0-9 _-]/g, '')).filter(Boolean))].slice(0, 15);
    if (cleanTags.length === 0) return { ok: false, status: 400, error: 'At least one valid tag is required' };
    normalizedPayload.tags = cleanTags;
  } else if (cleanAction === 'set_stage') {
    const stage = String(payload.stage || '').trim().toLowerCase();
    if (!PHOTO_STAGES.includes(stage)) return { ok: false, status: 400, error: `Invalid photo stage "${stage}"` };
    normalizedPayload.stage = stage;
  } else if (cleanAction === 'move_to_job') {
    const targetJobId = Number(payload.job_id ?? payload.jobId);
    if (!Number.isInteger(targetJobId) || targetJobId <= 0) {
      return { ok: false, status: 400, error: 'Valid target job_id is required' };
    }
    normalizedPayload.jobId = targetJobId;
  }

  return {
    ok: true,
    action: cleanAction,
    workspaceId: wid,
    projectId: pid,
    photoIds: uniqueIds,
    payload: normalizedPayload,
  };
}

export function filterPhotoFeed(photos = [], filters = {}) {
  const list = Array.isArray(photos) ? photos : [];
  const qText = String(filters.q || '').trim().toLowerCase();
  const stage = String(filters.stage || '').trim().toLowerCase();
  const tag = String(filters.tag || '').trim().toLowerCase();
  const crewId = filters.created_by ? Number(filters.created_by) : null;
  const onlyUnfiled = Boolean(filters.unfiled);
  const onlyAnnotated = Boolean(filters.annotated);
  const onlyGps = Boolean(filters.has_gps);
  const fromMs = filters.from ? Date.parse(filters.from) : null;
  const toMs = filters.to ? Date.parse(filters.to) : null;

  return list.filter((p) => {
    if (!p) return false;
    if (stage && String(p.stage || '').toLowerCase() !== stage) return false;
    if (tag) {
      const pTags = Array.isArray(p.tags) ? p.tags.map((t) => String(t).toLowerCase()) : [];
      if (!pTags.includes(tag)) return false;
    }
    if (crewId && Number(p.created_by) !== crewId) return false;
    if (onlyUnfiled && p.job_id) return false;
    if (onlyAnnotated && !p.has_annotated) return false;
    if (onlyGps && !(Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))) return false;
    if (fromMs && Number.isFinite(fromMs)) {
      const t = Date.parse(p.taken_at || '');
      if (!Number.isFinite(t) || t < fromMs) return false;
    }
    if (toMs && Number.isFinite(toMs)) {
      const t = Date.parse(p.taken_at || '');
      if (!Number.isFinite(t) || t > toMs) return false;
    }
    if (qText) {
      const hay = [p.caption, p.job_code, p.customer_name, ...(Array.isArray(p.tags) ? p.tags : [])]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(qText)) return false;
    }
    return true;
  });
}
