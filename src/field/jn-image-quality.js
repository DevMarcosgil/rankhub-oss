// src/field/jn-image-quality.js — JobNimbus parity JN-140:
// First-class Field photo upload-compression / image-quality setting.

import { q, one } from '../db.js';
import { fail } from '../crm/store.js';

export const IMAGE_QUALITY_PRESETS = Object.freeze({
  original: { preset: 'original', label: 'Original (no resize)', max_dimension_px: 4096, jpeg_quality: 95 },
  high: { preset: 'high', label: 'High (recommended for inspections)', max_dimension_px: 2560, jpeg_quality: 85 },
  balanced: { preset: 'balanced', label: 'Balanced (faster field uploads)', max_dimension_px: 1920, jpeg_quality: 78 },
  compact: { preset: 'compact', label: 'Compact (low signal / cellular)', max_dimension_px: 1280, jpeg_quality: 70 },
});

export function normalizeImageQualityPrefs(input = {}) {
  const key = String(input.preset || 'high').trim().toLowerCase();
  const base = IMAGE_QUALITY_PRESETS[key];
  if (!base) fail(400, 'Image quality preset must be original, high, balanced, or compact');
  return {
    preset: base.preset,
    max_dimension_px: base.max_dimension_px,
    jpeg_quality: base.jpeg_quality,
    strip_gps_on_share: input.strip_gps_on_share === undefined ? true : Boolean(input.strip_gps_on_share),
  };
}

export async function getImageQualityPrefs(scope) {
  const row = await one(
    'SELECT * FROM field_image_quality_prefs WHERE workspace_id=? AND project_id=? LIMIT 1',
    [scope.workspaceId, scope.projectId],
  );
  if (!row) return normalizeImageQualityPrefs({ preset: 'high', strip_gps_on_share: true });
  return normalizeImageQualityPrefs(row);
}

export async function saveImageQualityPrefs(scope, input) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Workspace and project scope are required');
  const prefs = normalizeImageQualityPrefs(input);
  await q(
    `INSERT INTO field_image_quality_prefs
      (workspace_id, project_id, preset, max_dimension_px, jpeg_quality, strip_gps_on_share, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       preset=VALUES(preset),
       max_dimension_px=VALUES(max_dimension_px),
       jpeg_quality=VALUES(jpeg_quality),
       strip_gps_on_share=VALUES(strip_gps_on_share),
       updated_by=VALUES(updated_by)`,
    [
      scope.workspaceId,
      scope.projectId,
      prefs.preset,
      prefs.max_dimension_px,
      prefs.jpeg_quality,
      prefs.strip_gps_on_share ? 1 : 0,
      scope.userId || null,
    ],
  );
  return getImageQualityPrefs(scope);
}
