// src/field/cc-voice-gps-offline.js
// CompanyCam Parity — Wave 2: EN/ES Voice Caption Parser, GPS Nearest-Assigned-Job Matcher,
// Walkthrough Video Frame Extraction, and Offline Capture Queue State Machine.
// Guardrails: jobScope='assigned' fail-closed, zero cost data leaked to crew, needs_bid drafts with cost_cents: null.

import crypto from 'node:crypto';
import { redactSensitiveText } from './cc-annotations-studio.js';

const DAMAGE_TAG_RULES = [
  { tag: 'hail_damage', patterns: [/\bhail\b/i, /\bgranizo\b/i, /\bbruise[ds]?\b/i] },
  { tag: 'wind_damage', patterns: [/\bwind\b/i, /\bviento\b/i, /\bcreased\b/i, /\bmissing shingle/i, /\btejas faltantes/i] },
  { tag: 'active_leak', patterns: [/\bleak(?:ing|s)?\b/i, /\bgotera/i, /\bwater intrusion\b/i, /\bfiltraci[oó]n\b/i] },
  { tag: 'flashing_issue', patterns: [/\bflashing\b/i, /\bchimney\b/i, /\bchimenea\b/i, /\bstep flashing\b/i, /\bpipe boot\b/i] },
  { tag: 'decking_rot', patterns: [/\brotted?\b/i, /\bsoft spot\b/i, /\bdecking\b/i, /\bmadera podrida\b/i, /\bplywood\b/i] },
  { tag: 'gutter_damage', patterns: [/\bgutter/i, /\bcanaleta/i, /\bdownspout/i, /\bfascia\b/i, /\bsoffit\b/i] },
  { tag: 'hvac_electrical', patterns: [/\bhvac\b/i, /\bpanel\b/i, /\bbreaker\b/i, /\bthermostat\b/i, /\baire acondicionado\b/i] },
  { tag: 'safety_hazard', patterns: [/\bhazard\b/i, /\bpeligro\b/i, /\bunsafe\b/i, /\bexposed wire/i, /\bmold\b/i, /\bmoho\b/i] },
];

const BID_TRIGGER_PATTERNS = [
  /\bneeds?\s+(?:a\s+)?(?:bid|quote|estimate|replacement|repair)\b/i,
  /\bnecesita\s+(?:presupuesto|cotizaci[oó]n|reparaci[oó]n|reemplazo)\b/i,
  /\badd\s+to\s+(?:scope|estimate)\b/i,
  /\breplace\s+(?:decking|flashing|shingles|panel|unit)\b/i,
];

const SPANISH_HINTS = /\b(techo|tejas|gotera|granizo|viento|madera|necesita|chimenea|canaleta|reparaci[oó]n|peligro|moho)\b/i;

export function parseVoiceCaptionAndTags(transcript, { jobId = null, photoId = null, actorId = null, nowIso = new Date().toISOString() } = {}) {
  const raw = String(transcript || '').trim();
  const redacted = redactSensitiveText(raw);
  const cleanText = redacted.text;
  const language = SPANISH_HINTS.test(cleanText) ? 'es' : 'en';

  const tags = [];
  for (const rule of DAMAGE_TAG_RULES) {
    if (rule.patterns.some((re) => re.test(cleanText))) {
      tags.push(rule.tag);
    }
  }

  const triggersBid = BID_TRIGGER_PATTERNS.some((re) => re.test(cleanText)) || tags.includes('active_leak') || tags.includes('decking_rot');
  const needsBidDraft = triggersBid
    ? {
        id: 'bid_' + crypto.randomBytes(5).toString('hex'),
        status: 'needs_bid',
        jobId: jobId ? String(jobId) : null,
        photoId: photoId ? String(photoId) : null,
        reportedBy: actorId ? String(actorId) : null,
        summary: cleanText,
        tags,
        cost_cents: null,
        estimate_status: 'awaiting_coordinator_review',
        createdAt: nowIso,
      }
    : null;

  return {
    caption: cleanText,
    language,
    redacted: redacted.redacted,
    tags,
    needsBidDraft,
  };
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function matchNearestAssignedJob({
  lat,
  lng,
  jobs = [],
  actorId,
  jobScope = 'assigned',
  maxRadiusMeters = 350,
}) {
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) {
    return { matched: false, reason: 'invalid_gps', candidates: [] };
  }
  if (jobScope === 'assigned' && !actorId) {
    return { matched: false, reason: 'missing_actor_for_assigned_scope', candidates: [] };
  }

  const eligible = [];
  for (const job of jobs) {
    if (!job || !job.id) continue;
    if (job.status === 'archived' || job.status === 'cancelled') continue;
    const jLat = Number(job.lat ?? job.latitude);
    const jLng = Number(job.lng ?? job.longitude);
    if (!Number.isFinite(jLat) || !Number.isFinite(jLng)) continue;

    if (jobScope === 'assigned') {
      const assigned = Array.isArray(job.assignedUserIds) ? job.assignedUserIds.map(String) : [];
      if (!assigned.includes(String(actorId))) continue;
    }

    const distanceMeters = Math.round(haversineMeters(nLat, nLng, jLat, jLng));
    if (distanceMeters <= maxRadiusMeters) {
      eligible.push({
        jobId: String(job.id),
        title: String(job.title || `Job ${job.id}`),
        address: String(job.address || ''),
        distanceMeters,
        withinGeofence: distanceMeters <= (Number(job.geofenceMeters) || 120),
      });
    }
  }

  eligible.sort((a, b) => a.distanceMeters - b.distanceMeters);
  if (eligible.length === 0) {
    return { matched: false, reason: 'no_job_within_radius', candidates: [] };
  }
  return {
    matched: true,
    reason: 'ok',
    bestMatch: eligible[0],
    candidates: eligible.slice(0, 5),
  };
}

export function buildWalkthroughFramePlan({
  videoId,
  jobId,
  durationSeconds,
  intervalSeconds = 10,
  maxFrames = 24,
  bookmarkSeconds = [],
  nowIso = new Date().toISOString(),
}) {
  if (!videoId || !jobId) throw new Error('videoId and jobId are required');
  const dur = Math.max(1, Number(durationSeconds) || 0);
  const step = Math.max(2, Number(intervalSeconds) || 10);
  const set = new Set();

  for (const b of bookmarkSeconds) {
    const t = Math.round(Number(b));
    if (Number.isFinite(t) && t >= 0 && t <= dur) set.add(t);
  }
  for (let t = 0; t <= dur && set.size < maxFrames; t += step) {
    set.add(t);
  }
  const timestamps = [...set].sort((a, b) => a - b).slice(0, maxFrames);

  return {
    planId: 'vfp_' + crypto.randomBytes(5).toString('hex'),
    videoId: String(videoId),
    jobId: String(jobId),
    durationSeconds: dur,
    frames: timestamps.map((sec, idx) => ({
      index: idx + 1,
      timestampSeconds: sec,
      label: `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`,
      isBookmark: bookmarkSeconds.map((b) => Math.round(Number(b))).includes(sec),
      status: 'pending_extract',
    })),
    createdAt: nowIso,
  };
}

export function createOfflineCaptureQueue() {
  return {
    items: [],
    seenHashes: new Set(),
  };
}

export function enqueueOfflineCapture(queue, item, nowMs = Date.now()) {
  if (!item?.jobId || !item?.localBlobKey) {
    throw new Error('jobId and localBlobKey are required for offline capture');
  }
  const contentHash =
    item.contentHash ||
    crypto
      .createHash('sha256')
      .update(`${item.jobId}:${item.localBlobKey}:${item.capturedAt || ''}:${item.byteSize || 0}`)
      .digest('hex');

  if (queue.seenHashes.has(contentHash)) {
    return { enqueued: false, duplicate: true, contentHash };
  }

  const record = {
    queueId: 'oq_' + crypto.randomBytes(5).toString('hex'),
    jobId: String(item.jobId),
    localBlobKey: String(item.localBlobKey),
    contentHash,
    caption: redactSensitiveText(item.caption || '').text,
    stage: item.stage || 'other',
    tags: Array.isArray(item.tags) ? [...new Set(item.tags.map(String))] : [],
    status: 'queued',
    attempts: 0,
    maxAttempts: 5,
    nextRetryAtMs: nowMs,
    lastError: null,
    createdAtMs: nowMs,
  };
  queue.seenHashes.add(contentHash);
  queue.items.push(record);
  return { enqueued: true, duplicate: false, record };
}

export function getReadyOfflineItems(queue, nowMs = Date.now()) {
  return queue.items.filter(
    (it) => (it.status === 'queued' || it.status === 'retry_wait') && it.nextRetryAtMs <= nowMs
  );
}

export function markOfflineAttemptFailed(queue, queueId, errorMessage, nowMs = Date.now()) {
  const item = queue.items.find((i) => i.queueId === queueId);
  if (!item) throw new Error(`Offline queue item not found: ${queueId}`);
  item.attempts += 1;
  item.lastError = String(errorMessage || 'upload_failed');
  if (item.attempts >= item.maxAttempts) {
    item.status = 'failed_needs_attention';
    item.nextRetryAtMs = Infinity;
  } else {
    const delayMs = 5000 * 3 ** (item.attempts - 1);
    item.status = 'retry_wait';
    item.nextRetryAtMs = nowMs + delayMs;
  }
  return item;
}

export function markOfflineUploaded(queue, queueId, remotePhotoId, nowMs = Date.now()) {
  const item = queue.items.find((i) => i.queueId === queueId);
  if (!item) throw new Error(`Offline queue item not found: ${queueId}`);
  item.status = 'uploaded';
  item.remotePhotoId = String(remotePhotoId);
  item.uploadedAtMs = nowMs;
  item.lastError = null;
  return item;
}

export function summarizeOfflineQueue(queue) {
  const counts = { queued: 0, retry_wait: 0, uploaded: 0, failed_needs_attention: 0 };
  for (const it of queue.items) {
    counts[it.status] = (counts[it.status] || 0) + 1;
  }
  return {
    total: queue.items.length,
    pending: counts.queued + counts.retry_wait,
    ...counts,
  };
}
