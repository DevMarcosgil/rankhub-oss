// src/field/companycam-evidence-stamp.js
// CompanyCam Upgrade Wave 3: Tamper-evident photo evidence stamp (SVG overlay + SHA-256 fingerprint)
// AND public-vs-internal EXIF/PII privacy policy (matches field-share.js: public galleries NEVER leak
// street addresses, customer names, money, or crew personal metadata).
// Node 22 ESM, zero external deps.

import crypto from 'node:crypto';

function escapeXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildEvidenceStampData({
  photoId,
  workspaceId,
  jobCode = '',
  companyName = '',
  stage = '',
  takenAtIso = '',
  crewName = '',
  lat = null,
  lng = null,
  headingDeg = null,
  audience = 'internal',
} = {}) {
  const isPublic = String(audience || 'internal').toLowerCase() === 'public';
  const cleanDate = String(takenAtIso || new Date().toISOString()).slice(0, 32);
  const cleanStage = String(stage || '').trim().toUpperCase().slice(0, 16);
  const cleanCompany = String(companyName || '').trim().slice(0, 80);

  const lines = [];
  if (cleanCompany) lines.push(cleanCompany);
  if (cleanStage) lines.push(`STAGE: ${cleanStage}`);
  lines.push(`TAKEN: ${cleanDate}`);

  if (!isPublic) {
    if (jobCode) lines.push(`JOB: ${String(jobCode).trim().slice(0, 40)}`);
    if (crewName) lines.push(`BY: ${String(crewName).trim().slice(0, 48)}`);
    if (typeof lat === 'number' && Number.isFinite(lat) && typeof lng === 'number' && Number.isFinite(lng)) {
      const hdg = typeof headingDeg === 'number' && Number.isFinite(headingDeg) ? ` · HDG ${Math.round(headingDeg)}°` : '';
      lines.push(`GPS: ${lat.toFixed(5)}, ${lng.toFixed(5)}${hdg}`);
    }
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify({ photoId, workspaceId, audience: isPublic ? 'public' : 'internal', lines }), 'utf8')
    .digest('hex');

  return {
    audience: isPublic ? 'public' : 'internal',
    lines,
    sha256: fingerprint,
    shortHash: fingerprint.slice(0, 12),
  };
}

export function renderEvidenceStampSvg(stampData, { width = 1200, barHeight = 56 } = {}) {
  const w = Math.max(320, Math.min(4096, Number(width) || 1200));
  const h = Math.max(40, Math.min(160, Number(barHeight) || 56));
  const text = [...(stampData?.lines || []), `ID:${stampData?.shortHash || ''}`].filter(Boolean).join('  |  ');
  const safeText = escapeXml(text.slice(0, 220));
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    `<rect x="0" y="0" width="${w}" height="${h}" fill="rgba(20,20,19,0.78)"/>`,
    `<text x="16" y="${Math.round(h * 0.64)}" fill="#FAF8F4" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="16" font-weight="600">${safeText}</text>`,
    `</svg>`,
  ].join('');
}

export function sanitizePhotoMetadataForPublicShare(photo = {}) {
  return {
    id: photo.id,
    kind: photo.kind || 'photo',
    stage: photo.stage || 'during',
    caption: String(photo.caption || '').slice(0, 300),
    taken_at: photo.taken_at || null,
    has_annotated: Boolean(photo.has_annotated),
    tags: Array.isArray(photo.tags) ? photo.tags.map((t) => String(t).slice(0, 40)).slice(0, 20) : [],
    width: Number(photo.width || 0) || null,
    height: Number(photo.height || 0) || null,
  };
}
