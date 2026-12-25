/**
 * CompanyCam Pro — 360° Panorama Hotspots, Dual-Camera PiP, Video Chapters & Evidence Watermark Engine
 */

import { escapeXml } from './annotations.js';
import { resolveBrandPalette } from './before-after.js';

export function normalize360Hotspot(raw = {}) {
  const yaw = Number(raw.yaw ?? 0);
  const pitch = Number(raw.pitch ?? 0);
  if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) {
    throw new Error('360 hotspot requires numeric yaw and pitch');
  }
  return {
    id: String(raw.id || `hs_${Date.now()}`),
    yaw: Math.max(-180, Math.min(180, Math.round(yaw * 100) / 100)),
    pitch: Math.max(-90, Math.min(90, Math.round(pitch * 100) / 100)),
    label: String(raw.label || 'Point of Interest').trim().slice(0, 120),
    linked_photo_id: raw.linked_photo_id != null ? Number(raw.linked_photo_id) : null,
    severity: ['low', 'medium', 'high'].includes(raw.severity) ? raw.severity : 'low',
  };
}

export function normalizeVideoChapters(chapters = []) {
  if (!Array.isArray(chapters)) return [];
  return chapters
    .map((c) => ({
      time_sec: Math.max(0, Math.round(Number(c.time_sec || 0))),
      title: String(c.title || 'Chapter').trim().slice(0, 120),
      tag: c.tag ? String(c.tag).trim().slice(0, 48) : null,
    }))
    .sort((a, b) => a.time_sec - b.time_sec);
}

export function normalizeDualCamMetadata(input = {}) {
  const pipCorner = ['top_left', 'top_right', 'bottom_left', 'bottom_right'].includes(input.pip_corner)
    ? input.pip_corner
    : 'top_right';
  return {
    rear_photo_url: String(input.rear_photo_url || ''),
    front_photo_url: String(input.front_photo_url || ''),
    pip_corner: pipCorner,
    pip_scale: Math.max(0.15, Math.min(0.4, Number(input.pip_scale ?? 0.25))),
  };
}

export function renderEvidenceWatermarkSvg({
  captured_at = new Date().toISOString(),
  lat = null,
  lng = null,
  job_name = '',
  address = '',
  author_name = '',
  brand_key = 'default',
  width = 1200,
  height = 900,
} = {}) {
  const palette = resolveBrandPalette(brand_key);
  const w = Math.max(300, Number(width) || 1200);
  const h = Math.max(200, Number(height) || 900);
  const stripH = 64;
  const y = h - stripH;

  const tsStr = new Date(captured_at).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const gpsStr = lat != null && lng != null ? `GPS ${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}` : 'GPS unavailable';
  const line1 = [job_name || palette.name, address].filter(Boolean).join(' · ');
  const line2 = [tsStr, gpsStr, author_name ? `Tech: ${author_name}` : null, palette.badge].filter(Boolean).join(' · ');

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">` +
    `<rect x="0" y="${y}" width="${w}" height="${stripH}" fill="${palette.primary}" fill-opacity="0.86" />` +
    `<rect x="0" y="${y}" width="${w}" height="3" fill="${palette.accent}" />` +
    `<text x="18" y="${y + 26}" fill="#FFFFFF" font-family="system-ui,sans-serif" font-size="16" font-weight="700">${escapeXml(line1)}</text>` +
    `<text x="18" y="${y + 49}" fill="#E2E8F0" font-family="ui-monospace,monospace" font-size="13">${escapeXml(line2)}</text>` +
    `</svg>`
  );
}
