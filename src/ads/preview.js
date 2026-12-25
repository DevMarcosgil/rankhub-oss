// D-A5-043 (GHL parity W9.4, Batch T): ad preview + shareable preview links. The preview is rendered locally from
// the stored spec — a feed card and a story card per ad — so a client can see the ad without a Meta account.
// Meta's own placement previews need the live credential and are not faked here. A share link is a random token
// (only its hash is stored), revocable, expiring after 30 days by default. Behind CRM_ADS_PREVIEW_LINKS.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { config } from '../config.js';
import { read as readCampaign } from './manager.js';

export const previewLinksOn = () => config.crm?.adsPreviewLinks === true;
const need = () => { if (!previewLinksOn()) fail(404, 'Not available on this server.', 'not_found'); };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const httpsOnly = (u) => (/^https:\/\/\S+$/i.test(String(u || '')) ? String(u) : '');

/** Pure: one ad -> the two local preview cards (feed + story) as an HTML fragment. */
export function previewHtml(spec, { brand = 'Your business' } = {}) {
  const ads = (spec?.adsets || []).flatMap((s) => s.ads || []);
  if (!ads.length) return '<p class="adpv-empty">This campaign has no ads yet.</p>';
  const card = (a, kind) => {
    const media = a.creative_type === 'carousel'
      ? `<div class="adpv-cards">${(a.cards || []).map((c) => `<figure><img src="${esc(httpsOnly(c.image_url))}" alt=""><figcaption>${esc(c.headline || '')}</figcaption></figure>`).join('')}</div>`
      : a.creative_type === 'video'
        ? `<div class="adpv-video">${a.video_id ? `Video ${esc(a.video_id)}` : 'Video'}${httpsOnly(a.image_url) ? `<img src="${esc(httpsOnly(a.image_url))}" alt="">` : ''}</div>`
        : httpsOnly(a.image_url) ? `<img class="adpv-img" src="${esc(httpsOnly(a.image_url))}" alt="">` : '';
    return `<article class="adpv adpv-${kind}"><header><strong>${esc(brand)}</strong><span>Sponsored</span></header><p>${esc(a.message)}</p>${media}<footer><div><strong>${esc(a.headline || '')}</strong><small>${esc(a.link || '')}</small></div><button type="button">${esc(String(a.cta || 'LEARN_MORE').replace(/_/g, ' '))}</button></footer></article>`;
  };
  return ads.map((a) => `<section class="adpv-wrap"><h3>${esc(a.name || 'Ad')}</h3><div class="adpv-row">${card(a, 'feed')}${card(a, 'story')}</div></section>`).join('');
}

export const PREVIEW_CSS = `.adpv-wrap{margin:0 0 28px}.adpv-row{display:flex;gap:18px;flex-wrap:wrap}.adpv{border:1px solid #ddd;border-radius:10px;padding:12px;max-width:400px;font-family:system-ui,sans-serif;background:#fff;color:#111}.adpv-story{max-width:230px}.adpv header{display:flex;justify-content:space-between;gap:8px}.adpv header span{color:#666;font-size:12px}.adpv-img{width:100%;border-radius:6px}.adpv-cards{display:flex;gap:6px;overflow-x:auto}.adpv-cards figure{margin:0;min-width:120px}.adpv-cards img{width:120px;height:120px;object-fit:cover;border-radius:6px}.adpv footer{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px}.adpv footer small{display:block;color:#666;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}.adpv button{background:#1877f2;color:#fff;border:0;border-radius:6px;padding:6px 10px}.adpv-video{background:#111;color:#fff;border-radius:6px;padding:28px 10px;text-align:center}.adpv-video img{max-width:100%}`;

export async function createPreviewLink(scope, campaignId, { days = 30 } = {}) {
  need();
  const c = await readCampaign(scope, campaignId);
  const token = crypto.randomBytes(24).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const span = Math.min(90, Math.max(1, Math.round(Number(days) || 30)));
  const r = await q('INSERT INTO ad_preview_links (workspace_id, project_id, campaign_id, token_hash, expires_at, created_by) VALUES (?,?,?,?, DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL ? DAY), ?)',
    [scope.workspaceId, scope.projectId, c.id, hash, span, scope.userId ?? null]);
  return { id: r.insertId, token, url: `/share/ad-preview/${token}`, expires_in_days: span };
}

export async function listPreviewLinks(scope, campaignId) {
  need();
  return q('SELECT id, campaign_id, expires_at, revoked_at, created_at FROM ad_preview_links WHERE workspace_id=? AND project_id=? AND campaign_id=? ORDER BY id DESC LIMIT 50',
    [scope.workspaceId, scope.projectId, Number(campaignId)]);
}

export async function revokePreviewLink(scope, id) {
  need();
  const r = await q('UPDATE ad_preview_links SET revoked_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Preview link not found, or already revoked');
  return { id: Number(id), revoked: true };
}

/** Public side: the campaign behind a live token, or null. Used by the /share/ad-preview route. */
export async function previewForToken(token) {
  if (!previewLinksOn()) return null;
  const hash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  const row = await one('SELECT * FROM ad_preview_links WHERE token_hash=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP(3))', [hash]);
  if (!row) return null;
  const c = await one('SELECT name, platform, spec FROM ad_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [row.campaign_id, row.workspace_id, row.project_id]);
  if (!c) return null;
  let spec = {}; try { spec = JSON.parse(c.spec); } catch { spec = {}; }
  return { name: c.name, platform: c.platform, spec };
}
