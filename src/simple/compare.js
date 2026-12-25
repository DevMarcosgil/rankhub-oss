// src/simple/compare.js — "Why they beat you": you / them / what to do, in plain rows. Spec 2026-10-04-simple-mode §5.
// Stored rows only; nothing here starts a paid call. A side with no data says "not measured yet", never a guess.
import { q, one } from '../db.js';
import { latestSnapshot } from '../tools/local.js';

const SPEC = [
  { key: 'reviews', label: 'Google reviews', higher: true, todo: 'Ask every paid customer for a review until you pass them.' },
  { key: 'rating', label: 'Star rating', higher: true, todo: 'Reply to every review and fix what the low ones say.' },
  { key: 'newest_review', label: 'Days since newest review', higher: false, src: 'newest_review_days', todo: 'Get a review this week; Google favours profiles that keep getting them.' },
  { key: 'profile_score', label: 'Google profile completeness', higher: true, todo: 'Finish your Google profile: services, photos, posts, hours.' },
  { key: 'service_pages', label: 'Pages about your services in your towns', higher: true, todo: 'Write one page per service per town.' },
  { key: 'speed', label: 'Time to start loading (ms)', higher: false, src: 'speed_ms', todo: 'Turn on caching at your host or ask your web person.' },
  { key: 'local_links', label: 'Links from local sites', higher: true, todo: 'Ask the chamber, suppliers and associations to list you.' },
];

export function compareRows({ ours = {}, theirs = {} } = {}) {
  return SPEC.map((s) => {
    const a = ours[s.src || s.key]; const b = theirs[s.src || s.key];
    let gap = 'unknown';
    if (a != null && b != null) {
      const na = Number(a); const nb = Number(b);
      gap = na === nb ? 'even' : (s.higher ? na > nb : na < nb) ? 'ahead' : 'behind';
    }
    return { key: s.key, label: s.label, ours: a ?? null, theirs: b ?? null, gap, todo: gap === 'behind' ? s.todo : null };
  });
}

// Local-looking source domains: government, schools, chambers, local papers, county and city sites.
export const LOCAL = /(\.gov$|\.ky\.us$|\.edu$|chamber|herald|register|news|journal|county|city)/i;
const daysSince = (d) => (d ? Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 86400000)) : null);
const median = (xs) => { const a = xs.filter((x) => x != null).map(Number).sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : null; };
const parse = (v, d) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
const host = (d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
const normName = (s) => String(s || '').toLowerCase().replace(/\b(llc|inc|co|corp|ltd|the)\b/g, ' ').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
// Backlinks we count as present (store.js STATUSES): lost, absent, blocked and error rows are not links.
const LINK_LIVE = '("live", "unverified", "mention-only")';

// local_rival_reviews.rival_key is the grid entity key (cid:..., d:<domain>, n:<name>; engines/local-compare.js).
// A rival named by domain or name matches its d:/n: key, or the cid of a grid business with that domain or name.
async function rivalKeys(projectId, rival) {
  const h = host(rival); const n = normName(rival);
  const keys = new Set([`d:${h}`, `n:${n}`]);
  const runs = await q('SELECT grid FROM map_rank_runs WHERE project_id = ? AND grid IS NOT NULL ORDER BY id DESC LIMIT 20', [projectId]);
  for (const r of runs) {
    for (const c of parse(r.grid, {})?.cells || []) {
      for (const t of c.top || []) if (t.cid && (host(t.domain) === h || normName(t.title) === n)) keys.add(`cid:${t.cid}`);
    }
  }
  return [...keys];
}

export async function loadCompare(project, profile, rivalDomain) {
  const ourHost = host(project.domain);
  const allowed = (profile.rivals || []).filter((r) => host(r) !== ourHost);
  const asked = String(rivalDomain || '').trim().toLowerCase();
  // Only a rival on the profile can be compared (the picker sends one); our own domain never is.
  const rival = allowed.find((r) => r.toLowerCase() === asked) || allowed[0] || null;
  if (!rival) return { rival: null, rows: [], measured: false, localLinks: { ours: [], theirs: [] }, ourReviews: null, rivalReviews: [] };
  const rivalHost = host(rival);
  const svc = (profile.services || []).map((s) => String(s).toLowerCase());
  const twn = (profile.towns || []).map((t) => String(t).toLowerCase());
  const slug = (x) => x.replace(/\s+/g, '-');
  const names = (txt) => { const t = String(txt || '').toLowerCase(); return svc.some((s) => t.includes(s) || t.includes(slug(s))) && twn.some((w) => t.includes(w) || t.includes(slug(w))); };

  // Ours: GBP snapshot (rating, votes), the latest finished audit for our CID in this workspace, the last crawl.
  const snap = await latestSnapshot(project.id);
  const prof = snap?.data?.profile || {};
  const ourCid = prof.cid || parse(project.settings, {})?.cid || null;
  const audit = ourCid ? await one('SELECT result, raw FROM gbp_audits WHERE cid = ? AND workspace_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [String(ourCid), project.workspace_id]) : null;
  const auditResult = audit ? parse(audit.result, {}) : null;
  const ourReviewTimes = (parse(audit?.raw, {})?.reviewsResult?.items || []).map((r) => Date.parse(r.timestamp)).filter(Number.isFinite);
  const crawl = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]);
  const pages = crawl ? await q('SELECT url, title, h1, ttfb_ms FROM crawl_pages WHERE crawl_id = ? AND status = 200', [crawl.id]) : [];
  const ourLinks = await q(`SELECT DISTINCT source_domain d FROM backlinks WHERE workspace_id = ? AND target = ? AND status IN ${LINK_LIVE}`, [project.workspace_id, ourHost]).catch(() => []);

  // Theirs: stored rival reviews, their sitemap pages, their backlinks (the backlink engine stores competitor targets too).
  const keys = await rivalKeys(project.id, rival);
  const rr = await one(`SELECT * FROM local_rival_reviews WHERE project_id = ? AND status = "done" AND (rival_key IN (${keys.map(() => '?').join(',')}) OR LOWER(name) = ?) ORDER BY fetched_at DESC LIMIT 1`, [project.id, ...keys, rival.toLowerCase()]);
  const theirPages = await q('SELECT url FROM competitor_pages WHERE project_id = ? AND domain = ?', [project.id, rivalHost]);
  const theirLinks = await q(`SELECT DISTINCT source_domain d FROM backlinks WHERE workspace_id = ? AND target = ? AND status IN ${LINK_LIVE}`, [project.workspace_id, rivalHost]).catch(() => []);

  const ours = {
    reviews: prof.rating?.votes_count ?? auditResult?.profile?.votes ?? null,
    rating: prof.rating?.value ?? auditResult?.profile?.rating ?? null,
    newest_review_days: ourReviewTimes.length ? daysSince(Math.max(...ourReviewTimes)) : null,
    profile_score: auditResult?.score ?? null,
    service_pages: crawl ? pages.filter((p) => names(`${p.title} ${p.h1} ${p.url}`)).length : null,
    speed_ms: median(pages.map((p) => p.ttfb_ms)),
    local_links: ourLinks.length ? ourLinks.filter((l) => LOCAL.test(l.d)).length : null,
  };
  const theirs = {
    reviews: rr?.reviews_count ?? null,
    rating: rr?.rating != null ? Number(rr.rating) : null,
    newest_review_days: daysSince(rr?.newest),
    profile_score: null,
    service_pages: theirPages.length ? theirPages.filter((p) => names(p.url)).length : null,
    speed_ms: null,
    local_links: theirLinks.length ? theirLinks.filter((l) => LOCAL.test(l.d)).length : null,
  };
  const measured = !!(rr || theirPages.length || theirLinks.length);
  return {
    rival, rows: compareRows({ ours, theirs }), measured,
    localLinks: { ours: ourLinks.map((l) => l.d), theirs: theirLinks.filter((l) => LOCAL.test(l.d)).map((l) => ({ rival, domain: l.d, url: null })) },
    ourReviews: ours.reviews, rivalReviews: rr ? [{ name: rr.name || rival, reviews_count: rr.reviews_count }] : [],
  };
}
