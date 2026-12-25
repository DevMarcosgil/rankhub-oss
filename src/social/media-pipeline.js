// Social media pipeline (GHL parity W7.4/W7.5, Batch S): per-network image copies at schedule time (D-A5-012),
// the project watermark (D-A5-021), Facebook background text posts (D-A5-008) and the Google Drive media picker
// (D-A5-090). Rendering is @napi-rs/canvas (already a dependency for the field photo tools). Every feature is
// behind its own flag and defaults off; with a flag off, compose() never calls into this module.
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail } from '../crm/store.js';
import { safeFetch } from '../util/safe-fetch.js';
import { uploadToLibrary } from '../crm/media-library.js';
import * as google from '../integrations/google.js';

// The size each network shows best, [width, height]. A copy is cover-cropped to the box, never stretched.
export const NETWORK_SIZES = { instagram: [1080, 1080], facebook: [1200, 630], linkedin: [1200, 627], twitter: [1600, 900], pinterest: [1000, 1500], youtube: [1280, 720], google: [1200, 900], tiktok: [1080, 1920] };
const isImageUrl = (u) => /\.(png|jpe?g|webp)(\?|#|$)/i.test(String(u || ''));

export async function resizeToBox(buffer, [w, h]) {
  const img = await loadImage(buffer);
  const scale = Math.max(w / img.width, h / img.height);
  const sw = Math.round(w / scale); const sh = Math.round(h / scale);
  const sx = Math.max(0, Math.round((img.width - sw) / 2)); const sy = Math.max(0, Math.round((img.height - sh) / 2));
  const canvas = createCanvas(w, h); const ctx = canvas.getContext('2d');
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
  return canvas.toBuffer('image/png');
}

const CORNERS = ['nw', 'ne', 'sw', 'se'];
export async function mediaSettings(scope) {
  const row = await one('SELECT * FROM social_media_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return { watermark_media_id: row?.watermark_media_id ? Number(row.watermark_media_id) : null, watermark_corner: CORNERS.includes(row?.watermark_corner) ? row.watermark_corner : 'se', watermark_pct: Math.min(60, Math.max(4, Number(row?.watermark_pct || 18))), watermark_channels: String(row?.watermark_channels || '').split(',').map((s) => s.trim()).filter(Boolean) };
}
export async function saveMediaSettings(scope, input) {
  if (!config.crm?.socialWatermark) fail(404, 'The watermark is not turned on for this install.');
  const corner = CORNERS.includes(input.corner) ? input.corner : 'se';
  const pct = Math.min(60, Math.max(4, Number(input.pct || 18)));
  const mediaId = input.media_id ? Number(input.media_id) : null;
  if (mediaId) { const m = await one('SELECT id FROM crm_media WHERE id=? AND workspace_id=? AND project_id=? AND kind=?', [mediaId, scope.workspaceId, scope.projectId, 'image']); if (!m) fail(400, 'Watermark image not found in this project'); }
  const channels = Array.isArray(input.channels) ? input.channels.map((s) => String(s).slice(0, 30)).join(',').slice(0, 255) : '';
  await q('INSERT INTO social_media_settings (workspace_id, project_id, watermark_media_id, watermark_corner, watermark_pct, watermark_channels) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE watermark_media_id=VALUES(watermark_media_id), watermark_corner=VALUES(watermark_corner), watermark_pct=VALUES(watermark_pct), watermark_channels=VALUES(watermark_channels)', [scope.workspaceId, scope.projectId, mediaId, corner, pct, channels]);
  return mediaSettings(scope);
}
async function applyWatermark(buffer, scope, channel, settings) {
  if (!settings.watermark_media_id) return buffer;
  if (settings.watermark_channels.length && !settings.watermark_channels.includes(channel)) return buffer;
  const wm = await one('SELECT storage_key FROM crm_media WHERE id=? AND workspace_id=? AND project_id=?', [settings.watermark_media_id, scope.workspaceId, scope.projectId]);
  if (!wm) return buffer;
  const { readBytes } = await import('../field/files.js');
  const mark = await loadImage(await readBytes(scope, wm.storage_key));
  const base = await loadImage(buffer);
  const canvas = createCanvas(base.width, base.height); const ctx = canvas.getContext('2d');
  ctx.drawImage(base, 0, 0);
  const w = Math.round(base.width * (settings.watermark_pct / 100)); const h = Math.round(mark.height * (w / mark.width));
  const pad = Math.round(base.width * 0.02);
  const x = settings.watermark_corner.endsWith('e') ? base.width - w - pad : pad;
  const y = settings.watermark_corner.startsWith('s') ? base.height - h - pad : pad;
  ctx.globalAlpha = 0.9; ctx.drawImage(mark, x, y, w, h); ctx.globalAlpha = 1;
  return canvas.toBuffer('image/png');
}

// D-A5-012 + D-A5-021: at schedule time, make one copy per channel network (resized, then watermarked) and store
// each in the media library; returns { [originalUrl]: { [network]: newUrl } }. Non-image media passes through.
export async function prepareMedia(scope, post, { fetchBytes = null } = {}) {
  const out = {};
  const media = Array.isArray(post.media) ? post.media : [];
  const channels = Array.isArray(post.channels) ? post.channels : [];
  if (!config.crm?.socialResize || !media.length || !channels.length) return out;
  const settings = config.crm?.socialWatermark ? await mediaSettings(scope) : null;
  for (const url of media) {
    if (!isImageUrl(url)) continue;
    let buffer;
    try { buffer = fetchBytes ? await fetchBytes(url) : Buffer.from(await (await safeFetch(url)).arrayBuffer()); } catch { continue; }
    out[url] = {};
    for (const ch of channels) {
      const net = String(ch).split(':')[0];
      const box = NETWORK_SIZES[net]; if (!box) continue;
      try {
        let copy = await resizeToBox(buffer, box);
        if (settings) copy = await applyWatermark(copy, scope, net, settings);
        const saved = await uploadToLibrary(scope, { buffer: copy, filename: `social-${net}-${Date.now()}.png` });
        if (saved?.url) out[url][net] = saved.url;
      } catch { /* one network's copy failing never blocks the post */ }
    }
  }
  return out;
}

// D-A5-008: Facebook's coloured-background text posts, rendered as an image (the Graph API has no background
// parameter for Page posts, so the rendered image IS the post's photo).
export const FB_BACKGROUNDS = { red: '#d92d20', orange: '#ec4a0a', amber: '#dc8a03', green: '#067647', teal: '#0e7490', blue: '#175cd3', purple: '#6941c6', pink: '#c11574', dark: '#1d2939' };
export function renderTextBackground(text, color = 'blue') {
  const bg = FB_BACKGROUNDS[color] || FB_BACKGROUNDS.blue;
  const canvas = createCanvas(1200, 630); const ctx = canvas.getContext('2d');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, 1200, 630);
  ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const words = String(text || '').slice(0, 280).split(/\s+/); const lines = []; let line = '';
  ctx.font = 'bold 54px sans-serif';
  for (const w of words) { const t = line ? `${line} ${w}` : w; if (ctx.measureText(t).width > 1000 && line) { lines.push(line); line = w; } else line = t; }
  if (line) lines.push(line);
  const lh = 68; const y0 = 315 - ((lines.length - 1) * lh) / 2;
  lines.slice(0, 7).forEach((l, i) => ctx.fillText(l, 600, y0 + i * lh));
  return canvas.toBuffer('image/png');
}

// D-A5-090: list image/video files from the workspace's connected Google Drive and copy one into the media
// library. The Drive connection is the workspace Google connection (full drive scope); no connection, no picker.
export async function listDriveMedia(scope, { http = fetch } = {}) {
  if (!config.crm?.socialDriveMedia) fail(404, 'The Drive media picker is not turned on for this install.');
  const token = await google.accessToken(scope.workspaceId, { http }).catch(() => null);
  if (!token) fail(409, 'Google is not connected for this workspace.');
  const query = encodeURIComponent("(mimeType contains 'image/' or mimeType contains 'video/') and trashed = false");
  const res = await http(`https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name,mimeType,size)&pageSize=100&orderBy=modifiedTime desc`, { headers: { Authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) fail(502, `Google Drive answered ${res.status}`);
  return (json.files || []).map((f) => ({ id: f.id, name: f.name, mime: f.mimeType, bytes: Number(f.size || 0) }));
}
export async function importDriveMedia(scope, fileId, { http = fetch } = {}) {
  if (!config.crm?.socialDriveMedia) fail(404, 'The Drive media picker is not turned on for this install.');
  const token = await google.accessToken(scope.workspaceId, { http }).catch(() => null);
  if (!token) fail(409, 'Google is not connected for this workspace.');
  const meta = await (await http(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=name,mimeType`, { headers: { Authorization: `Bearer ${token}` } })).json().catch(() => ({}));
  const res = await http(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) fail(502, `Google Drive answered ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  const ext = String(meta.mimeType || '').includes('png') ? 'png' : String(meta.mimeType || '').includes('webp') ? 'webp' : String(meta.mimeType || '').includes('mp4') ? 'mp4' : 'jpg';
  const saved = await uploadToLibrary(scope, { buffer, filename: String(meta.name || `drive-file.${ext}`).slice(0, 120) });
  return saved;
}
