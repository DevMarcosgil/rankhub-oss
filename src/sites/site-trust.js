// src/sites/site-trust.js - the two "proof" blocks of a native site (Roofr RX-w7-06, no migration): Google reviews and a project photo
// showcase. Both show only records that already exist in this workspace and project, chosen by the owner somewhere else:
//   reviews   crm_reviews rows that came from Google (source google), are 4 or 5 stars, have text, are not spam, and have
//             "show in widget" on (the owner's per-review switch in Reputation). Nothing is fetched, invented or seeded.
//   photos    the photos the owner picked, one by one, on a published showcase link (field_share_links kind showcase, photo_ids).
//             A showcase link with no picked photos (it would show a whole job) shows nothing here. A trashed photo never shows.
// Neither carries a customer name or an address by default: the reviewer's name is off unless the owner turns it on for the block, and
// a photo is only its thumbnail address and a fixed alt text (its caption, job code and address are never read here).
import { q } from '../db.js';
import { linkPhotos } from '../field/share-pages.js';

export const MAX_REVIEWS = 6;
export const MAX_PHOTOS = 12;

// "Ada Lovelace" -> "Ada L."; one word stays; blank stays blank.
export const shortName = (n) => {
  const p = String(n ?? '').trim().split(/\s+/).filter(Boolean);
  if (!p.length) return '';
  return (p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]).slice(0, 60);
};

const idsOf = (v) => {
  let a = v;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = null; } }
  return Array.isArray(a) ? [...new Set(a.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
};

export async function siteReviews(site, limit = MAX_REVIEWS) {
  const rows = await q("SELECT author, rating, body FROM crm_reviews WHERE workspace_id=? AND project_id=? AND source='google' AND show_in_widget=1 AND spam_status<>'spam' AND rating >= 4 AND body <> '' ORDER BY reviewed_at DESC, id DESC LIMIT ?",
    [site.workspace_id, site.project_id, Math.min(MAX_REVIEWS, Math.max(1, Number(limit) || MAX_REVIEWS))]);
  return rows.map((r) => ({ author: shortName(r.author), rating: Math.min(5, Math.max(4, Number(r.rating))), body: String(r.body).replace(/\s+/g, ' ').trim().slice(0, 300) }));
}

export async function sitePhotos(site, appOrigin = '', limit = MAX_PHOTOS) {
  const max = Math.min(MAX_PHOTOS, Math.max(1, Number(limit) || MAX_PHOTOS));
  const links = await q("SELECT id, workspace_id, project_id, kind, token, photo_ids FROM field_share_links WHERE workspace_id=? AND project_id=? AND kind='showcase' AND token IS NOT NULL AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY id DESC LIMIT 20",
    [site.workspace_id, site.project_id]);
  const out = [];
  for (const l of links) {
    const ids = idsOf(l.photo_ids);
    if (!ids.length) continue; // opt-in per photo: a link that was not curated shows nothing here
    const rows = await linkPhotos({ workspace_id: l.workspace_id, project_id: l.project_id, kind: 'showcase', job_id: null, photo_ids: ids });
    for (const p of rows) {
      if (p.kind !== 'photo' || out.length >= max) continue;
      out.push({ src: `${appOrigin}/s/${l.token}/thumb/${p.id}`, alt: 'Completed roofing project photo' });
    }
    if (out.length >= max) break;
  }
  return out;
}
