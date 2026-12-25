// src/field/cc-before-after-and-reports.js
// CompanyCam Parity — Wave 1: Before/After Studio, Showcase Draft Promotion, and Stage-Grouped Photo Reports
// Guardrails: Ship Dark (drafts only), blocks frozen acmeroofing.example, strips EXIF/PII on public share,
// Mig-253 SHA-256 hashed share tokens with expiry & revocation, brand-compliant footers.

import crypto from 'node:crypto';
import { redactSensitiveText } from './cc-annotations-studio.js';

export const ALLOWED_BA_LAYOUTS = Object.freeze(['side_by_side', 'split_slider', 'stacked', 'grid_2x2']);
export const ALLOWED_REPORT_TEMPLATES = Object.freeze([
  'inspection',
  'adjuster',
  'completion',
  'walkthrough',
  'insurance_packet',
]);
export const ALLOWED_STAGES = Object.freeze([
  'arrival',
  'before',
  'inspection',
  'damage',
  'tear_off',
  'decking',
  'in_progress',
  'after',
  'closeout',
  'other',
]);

const FROZEN_DOMAINS = Object.freeze(['acmeroofing.example', 'www.acmeroofing.example']);

export const BRAND_FOOTERS = Object.freeze({
  crr: 'Acme Roofing · Insured · (555) 010-0100',
  cps: 'Acme Property Services · Insured · (555) 010-0100',
  cbr: 'Central Kentucky Roofing · Insured · (555) 010-0100',
  realty: 'Acme Property Group · Keller Williams Commonwealth',
  facility: 'Facility Maintenance Documentation · 100 Facility Way, Sampletown, KY 40001',
  default: 'RankHub Field Documentation',
});

const PII_EXIF_KEYS = new Set([
  'gps',
  'gpsLatitude',
  'gpsLongitude',
  'lat',
  'lng',
  'latitude',
  'longitude',
  'ownerName',
  'customerPhone',
  'customerEmail',
  'streetAddress',
  'accessCode',
  'lockboxCode',
  'exifRaw',
  'deviceSerial',
]);

export function stripPhotoPiiAndExif(photo) {
  if (!photo || typeof photo !== 'object') return null;
  const clean = {};
  for (const [k, v] of Object.entries(photo)) {
    if (PII_EXIF_KEYS.has(k)) continue;
    clean[k] = v;
  }
  const cap = redactSensitiveText(photo.caption || '');
  clean.caption = cap.text;
  clean.exifStripped = true;
  clean.piiStripped = true;
  return clean;
}

export function createBeforeAfterPair({
  jobId,
  brandKey = 'crr',
  layout = 'split_slider',
  title = '',
  beforePhoto,
  afterPhoto,
  extraPairs = [],
  includeBrandBar = true,
  nowIso = new Date().toISOString(),
}) {
  if (!jobId) throw new Error('jobId is required');
  if (!beforePhoto?.id || !afterPhoto?.id) {
    throw new Error('Both beforePhoto and afterPhoto with valid id are required');
  }
  if (!ALLOWED_BA_LAYOUTS.includes(layout)) {
    throw new Error(`Unsupported Before/After layout: ${layout}`);
  }

  const sanitizedBefore = stripPhotoPiiAndExif(beforePhoto);
  const sanitizedAfter = stripPhotoPiiAndExif(afterPhoto);
  const sanitizedExtras = Array.isArray(extraPairs)
    ? extraPairs.slice(0, 2).map((p) => ({
        before: stripPhotoPiiAndExif(p.before),
        after: stripPhotoPiiAndExif(p.after),
      }))
    : [];

  return {
    id: 'ba_' + crypto.randomBytes(6).toString('hex'),
    jobId: String(jobId),
    brandKey,
    layout,
    title: redactSensitiveText(title || 'Before & After Comparison').text,
    beforePhoto: sanitizedBefore,
    afterPhoto: sanitizedAfter,
    extraPairs: sanitizedExtras,
    includeBrandBar: Boolean(includeBrandBar),
    footerText: BRAND_FOOTERS[brandKey] || BRAND_FOOTERS.default,
    exifStripped: true,
    status: 'draft',
    createdAt: nowIso,
  };
}

export function promoteBeforeAfterToShowcaseDraft(pair, { targetDomain, city = '', serviceType = '', nowIso = new Date().toISOString() }) {
  if (!pair?.id) throw new Error('Valid Before/After pair is required');
  const domain = String(targetDomain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');

  if (!domain) {
    return { ok: false, blocked: true, reason: 'targetDomain is required' };
  }
  if (FROZEN_DOMAINS.includes(domain)) {
    return {
      ok: false,
      blocked: true,
      reason: `Domain ${domain} is frozen (read-only) and cannot receive showcase drafts`,
    };
  }

  return {
    ok: true,
    blocked: false,
    draft: {
      id: 'sc_' + crypto.randomBytes(6).toString('hex'),
      sourcePairId: pair.id,
      jobId: pair.jobId,
      targetDomain: domain,
      city: redactSensitiveText(city).text,
      serviceType: redactSensitiveText(serviceType).text,
      title: pair.title,
      layout: pair.layout,
      beforePhotoId: pair.beforePhoto.id,
      afterPhotoId: pair.afterPhoto.id,
      exifStripped: true,
      auto_publish: false,
      status: 'draft_pending_review',
      createdAt: nowIso,
    },
  };
}

export function createHashedShareToken({ ttlHours = 168, nowMs = Date.now() } = {}) {
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const clampedHours = Math.max(1, Math.min(24 * 90, Number(ttlHours) || 168));
  const expiresAt = new Date(nowMs + clampedHours * 3600 * 1000).toISOString();
  return {
    rawToken,
    record: {
      tokenHash,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt,
      revokedAt: null,
    },
  };
}

export function verifyHashedShareToken(rawToken, record, nowMs = Date.now()) {
  if (!rawToken || !record?.tokenHash) return { valid: false, reason: 'missing_token' };
  if (record.revokedAt) return { valid: false, reason: 'revoked' };
  if (record.expiresAt && nowMs > Date.parse(record.expiresAt)) {
    return { valid: false, reason: 'expired' };
  }
  const actualHash = crypto.createHash('sha256').update(String(rawToken)).digest('hex');
  const a = Buffer.from(actualHash, 'hex');
  const b = Buffer.from(String(record.tokenHash), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'mismatch' };
  }
  return { valid: true, reason: 'ok' };
}

export function revokeShareToken(record, nowIso = new Date().toISOString()) {
  return { ...record, revokedAt: nowIso };
}

export function buildStageGroupedPhotoReport({
  jobId,
  jobTitle,
  brandKey = 'crr',
  template = 'inspection',
  photos = [],
  includeAnnotations = true,
  publicShare = true,
  summaryNote = '',
  nowIso = new Date().toISOString(),
}) {
  if (!jobId) throw new Error('jobId is required');
  if (!ALLOWED_REPORT_TEMPLATES.includes(template)) {
    throw new Error(`Unsupported report template: ${template}`);
  }

  const stageOrder = new Map(ALLOWED_STAGES.map((s, idx) => [s, idx]));
  const buckets = new Map();

  for (const raw of photos) {
    if (!raw || !raw.id) continue;
    const stage = ALLOWED_STAGES.includes(raw.stage) ? raw.stage : 'other';
    const item = publicShare ? stripPhotoPiiAndExif(raw) : { ...raw, caption: redactSensitiveText(raw.caption || '').text };
    delete item.cost_cents;
    delete item.margin_pct;
    delete item.internal_notes;
    item.stage = stage;
    item.includeAnnotations = Boolean(includeAnnotations);

    if (!buckets.has(stage)) buckets.set(stage, []);
    buckets.get(stage).push(item);
  }

  const sections = [...buckets.entries()]
    .sort((a, b) => (stageOrder.get(a[0]) ?? 99) - (stageOrder.get(b[0]) ?? 99))
    .map(([stage, items]) => ({
      stage,
      label: stage.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      photoCount: items.length,
      photos: items,
    }));

  const share = publicShare ? createHashedShareToken({ ttlHours: 168 }) : null;

  return {
    id: 'rpt_' + crypto.randomBytes(6).toString('hex'),
    jobId: String(jobId),
    jobTitle: redactSensitiveText(jobTitle || `Job ${jobId}`).text,
    brandKey,
    template,
    footerText: BRAND_FOOTERS[brandKey] || BRAND_FOOTERS.default,
    summaryNote: redactSensitiveText(summaryNote).text,
    includeAnnotations: Boolean(includeAnnotations),
    publicShare: Boolean(publicShare),
    exifStripped: Boolean(publicShare),
    totalPhotos: sections.reduce((acc, s) => acc + s.photoCount, 0),
    toc: sections.map((s) => ({ stage: s.stage, label: s.label, photoCount: s.photoCount })),
    sections,
    shareTokenRecord: share ? share.record : null,
    oneTimeShareToken: share ? share.rawToken : null,
    status: 'draft',
    createdAt: nowIso,
  };
}
