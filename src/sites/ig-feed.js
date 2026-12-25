// Instagram feed widget data (GHL parity W5.4, D-A4-019). Behind a flag that is off until someone switches it on: SITES_INSTAGRAM_FEED=1.
// The account comes from the project's own Instagram connection (project_connections kind=instagram, with a token and an igUserId); with
// no flag, no connection or an error from Instagram the widget draws nothing and the page is unaffected. The last pull is kept in
// site_ig_cache and reused for an hour, so a busy page makes at most one call an hour. Only https pictures and instagram.com links are kept.
import { q, one } from '../db.js';
import { unseal } from '../vault.js';

export const igEnabled = () => process.env.SITES_INSTAGRAM_FEED === '1';
const FRESH_MS = 3600000; const RETRY_MS = 600000;

// Pure: the Graph API answer -> what the page may show.
export function mediaFromGraph(body, limit = 12) {
  const out = [];
  for (const m of Array.isArray(body?.data) ? body.data : []) {
    const image = String(m.media_type === 'VIDEO' ? (m.thumbnail_url || '') : (m.media_url || ''));
    const link = String(m.permalink || '');
    if (!/^https:\/\/[^\s"'<>]+$/.test(image) || !/^https:\/\/(www\.)?instagram\.com\/[^\s"'<>]+$/.test(link)) continue;
    const caption = String(m.caption || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    out.push({ image, permalink: link, caption, alt: caption.slice(0, 100) || 'Instagram picture' });
    if (out.length >= limit) break;
  }
  return out;
}
async function pull(site, { http = globalThis.fetch } = {}) {
  const row = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='instagram'", [site.workspace_id, site.project_id]);
  if (!row) return { media: [], error: 'No Instagram account is connected to this project' };
  let c; try { c = unseal(row.encrypted_config, `${site.workspace_id}:${site.project_id}:instagram`); } catch { return { media: [], error: 'The Instagram connection could not be read' }; }
  if (!c?.token || !/^\d{5,30}$/.test(String(c.igUserId || ''))) return { media: [], error: 'The Instagram connection needs a token and an account id' };
  try {
    const res = await http(`https://graph.facebook.com/v21.0/${encodeURIComponent(c.igUserId)}/media?fields=id,media_type,media_url,thumbnail_url,permalink,caption&limit=12`, { headers: { Authorization: `Bearer ${c.token}` }, signal: AbortSignal.timeout(6000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { media: [], error: `Instagram answered ${res.status}` };
    return { media: mediaFromGraph(body), error: '' };
  } catch (e) { return { media: [], error: String(e.message || 'Instagram did not answer').slice(0, 150) }; }
}
export async function igMedia(site, { http } = {}) {
  if (!igEnabled()) return [];
  const row = await one('SELECT media, error, fetched_at FROM site_ig_cache WHERE workspace_id=? AND project_id=?', [site.workspace_id, site.project_id]);
  const age = row ? Date.now() - new Date(row.fetched_at).getTime() : Infinity;
  const fresh = row && age < (row.error ? RETRY_MS : FRESH_MS);
  const cached = (() => { try { return row?.media ? JSON.parse(row.media) : []; } catch { return []; } })();
  if (fresh) return cached;
  const refresh = async () => {
    const r = await pull(site, { http });
    // a failed pull keeps the last good pictures
    const media = r.error && cached.length ? cached : r.media;
    await q('INSERT INTO site_ig_cache (workspace_id, project_id, media, error, fetched_at) VALUES (?,?,?,?,CURRENT_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE media=VALUES(media), error=VALUES(error), fetched_at=VALUES(fetched_at)', [site.workspace_id, site.project_id, JSON.stringify(media), r.error.slice(0, 160)]);
    return media;
  };
  if (row) { refresh().catch(() => {}); return cached; } // serve the old pictures at once, refresh behind
  return refresh();
}
