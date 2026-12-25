// src/field/cc-comments-and-timeline.js
// CompanyCam Parity — Wave 3: Comment Threading with @Mentions, Live Project Timeline Feed, & Guest Upload Links.
// Guardrails: redacts access codes, respects jobScope/money.view on mention payloads, Mig-253 hashed guest upload tokens.

import crypto from 'node:crypto';
import { redactSensitiveText } from './cc-annotations-studio.js';
import { createHashedShareToken, verifyHashedShareToken } from './cc-before-after-and-reports.js';

const MENTION_RE = /@([a-zA-Z0-9._-]{2,32})/g;

export function extractMentions(body) {
  const handles = new Set();
  for (const m of String(body || '').matchAll(MENTION_RE)) {
    handles.add(m[1].toLowerCase());
  }
  return [...handles];
}

export function createPhotoComment({
  jobId,
  photoId = null,
  parentCommentId = null,
  authorId,
  authorName = '',
  body,
  teamMembers = [],
  nowIso = new Date().toISOString(),
}) {
  if (!jobId || !authorId) throw new Error('jobId and authorId are required');
  const red = redactSensitiveText(String(body || '').trim());
  if (!red.text) throw new Error('Comment body cannot be empty');

  const rawHandles = extractMentions(red.text);
  const memberByHandle = new Map();
  for (const m of teamMembers) {
    if (!m?.id || !m?.handle) continue;
    memberByHandle.set(String(m.handle).toLowerCase(), m);
  }

  const notifications = [];
  const resolvedMentions = [];
  for (const h of rawHandles) {
    const member = memberByHandle.get(h);
    if (!member) continue;
    if (member.jobScope === 'assigned') {
      const assigned = Array.isArray(member.assignedJobIds) ? member.assignedJobIds.map(String) : [];
      if (!assigned.includes(String(jobId))) continue;
    }
    resolvedMentions.push({ userId: String(member.id), handle: h });
    notifications.push({
      recipientUserId: String(member.id),
      type: 'photo_comment_mention',
      jobId: String(jobId),
      photoId: photoId ? String(photoId) : null,
      preview: red.text.slice(0, 120),
      createdAt: nowIso,
    });
  }

  return {
    comment: {
      id: 'cmt_' + crypto.randomBytes(6).toString('hex'),
      jobId: String(jobId),
      photoId: photoId ? String(photoId) : null,
      parentCommentId: parentCommentId ? String(parentCommentId) : null,
      authorId: String(authorId),
      authorName: String(authorName || ''),
      body: red.text,
      redacted: red.redacted,
      mentions: resolvedMentions,
      createdAt: nowIso,
    },
    notifications,
  };
}

export function buildProjectTimeline({
  photos = [],
  annotations = [],
  checklists = [],
  beforeAfters = [],
  reports = [],
  comments = [],
  limit = 100,
} = {}) {
  const events = [];

  for (const p of photos) {
    if (!p?.id || p.deletedAt) continue;
    events.push({
      kind: 'photo',
      id: String(p.id),
      at: p.capturedAt || p.createdAt || '',
      actorId: p.authorId || null,
      summary: p.caption || `Uploaded ${p.stage || 'field'} photo`,
      stage: p.stage || 'other',
    });
  }
  for (const a of annotations) {
    if (!a?.photoId) continue;
    events.push({
      kind: 'annotation',
      id: `${a.photoId}:v${a.version || 1}`,
      at: a.updatedAt || '',
      actorId: a.actorId || null,
      summary: `Updated markup (${a.totalLayers ?? a.layers?.length ?? 0} layers)`,
    });
  }
  for (const c of checklists) {
    if (!c?.id) continue;
    events.push({
      kind: 'checklist',
      id: String(c.id),
      at: c.updatedAt || c.createdAt || '',
      actorId: c.assignedUserId || null,
      summary: `${c.title || 'Checklist'} updated`,
    });
  }
  for (const ba of beforeAfters) {
    if (!ba?.id) continue;
    events.push({
      kind: 'before_after',
      id: String(ba.id),
      at: ba.createdAt || '',
      actorId: null,
      summary: `Created Before/After: ${ba.title || ba.layout}`,
    });
  }
  for (const r of reports) {
    if (!r?.id) continue;
    events.push({
      kind: 'report',
      id: String(r.id),
      at: r.createdAt || '',
      actorId: null,
      summary: `Generated ${r.template} photo report (${r.totalPhotos ?? 0} photos)`,
    });
  }
  for (const cm of comments) {
    if (!cm?.id) continue;
    events.push({
      kind: 'comment',
      id: String(cm.id),
      at: cm.createdAt || '',
      actorId: cm.authorId || null,
      summary: cm.body,
    });
  }

  events.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const sliced = events.slice(0, Math.max(1, Number(limit) || 100));

  const dayMap = new Map();
  for (const ev of sliced) {
    const day = ev.at && ev.at.length >= 10 ? ev.at.slice(0, 10) : 'undated';
    if (!dayMap.has(day)) dayMap.set(day, []);
    dayMap.get(day).push(ev);
  }

  return {
    totalEvents: sliced.length,
    days: [...dayMap.entries()].map(([date, items]) => ({ date, count: items.length, events: items })),
  };
}

export function createGuestUploadLink({
  jobId,
  label = 'Guest Photo Upload',
  defaultStage = 'other',
  maxPhotos = 25,
  ttlHours = 72,
  nowMs = Date.now(),
}) {
  if (!jobId) throw new Error('jobId is required');
  const { rawToken, record } = createHashedShareToken({ ttlHours, nowMs });
  return {
    oneTimeUploadToken: rawToken,
    linkRecord: {
      id: 'gul_' + crypto.randomBytes(5).toString('hex'),
      jobId: String(jobId),
      label: redactSensitiveText(label).text,
      defaultStage,
      maxPhotos: Math.max(1, Math.min(200, Number(maxPhotos) || 25)),
      uploadedCount: 0,
      tokenRecord: record,
    },
  };
}

export function validateGuestUploadAttempt(rawToken, linkRecord, { batchCount = 1, nowMs = Date.now() } = {}) {
  const tok = verifyHashedShareToken(rawToken, linkRecord?.tokenRecord, nowMs);
  if (!tok.valid) return { allowed: false, reason: tok.reason };
  if (linkRecord.uploadedCount + batchCount > linkRecord.maxPhotos) {
    return { allowed: false, reason: 'quota_exceeded' };
  }
  return { allowed: true, reason: 'ok', remainingAfter: linkRecord.maxPhotos - (linkRecord.uploadedCount + batchCount) };
}
