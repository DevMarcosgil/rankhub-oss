// src/field/jn-upload-quality.js — JobNimbus parity gap JN-140:
// Photo upload quality / compression presets so crews on slow rural connections
// can choose Compact/Balanced/High/Original before client-side upload.

import { q, one } from '../db.js';
import { fail } from '../crm/store.js';

export const QUALITY_PRESETS = Object.freeze({
  original: { preset: 'original', label: 'Original (no resize)', max_dimension_px: 0, jpeg_quality: 100 },
  high: { preset: 'high', label: 'High (2560px · 85%)', max_dimension_px: 2560, jpeg_quality: 85 },
  balanced: { preset: 'balanced', label: 'Balanced (1920px · 78%)', max_dimension_px: 1920, jpeg_quality: 78 },
  compact: { preset: 'compact', label: 'Compact / Low Signal (1280px · 70%)', max_dimension_px: 1280, jpeg_quality: 70 },
});

export function normalizeUploadQuality(input = {}) {
  const key = String(input.preset || 'high').trim().toLowerCase();
  const base = QUALITY_PRESETS[key] || QUALITY_PRESETS.high;
  return {
    preset: base.preset,
    label: base.label,
    max_dimension_px: base.max_dimension_px,
    jpeg_quality: base.jpeg_quality,
    strip_gps: Boolean(input.strip_gps ?? input.stripGps),
  };
}

export async function getUploadQualityPref(scope) {
  const row = await one(
    'SELECT * FROM field_upload_quality_prefs WHERE workspace_id=? AND project_id=? LIMIT 1',
    [scope.workspaceId, scope.projectId],
  );
  if (!row) return normalizeUploadQuality({ preset: 'high' });
  return normalizeUploadQuality(row);
}

export async function saveUploadQualityPref(scope, input) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Workspace and project scope are required');
  const pref = normalizeUploadQuality(input);
  await q(
    `INSERT INTO field_upload_quality_prefs
      (workspace_id, project_id, preset, max_dimension_px, jpeg_quality, strip_gps, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       preset=VALUES(preset), max_dimension_px=VALUES(max_dimension_px),
       jpeg_quality=VALUES(jpeg_quality), strip_gps=VALUES(strip_gps), updated_by=VALUES(updated_by)`,
    [scope.workspaceId, scope.projectId, pref.preset, pref.max_dimension_px, pref.jpeg_quality, pref.strip_gps ? 1 : 0, scope.userId || null],
  );
  return getUploadQualityPref(scope);
}
