// Post scheduler (lane B): per-platform cadence caps read from data/rules/social-posting-laws.json
// (SPL-C1..C4, the `cap: { channel, perDay }` field), the FB-group image rule (SPL-F1) via the shared publish
// gate, and the queue insert. Publishing itself stays with the social_publish job (Facebook Page only today);
// other channels are queued as a plan and say so.
import { q } from '../db.js';
import { loadPack } from '../harvest/rules.js';
import { prePublishQA } from '../harvest/qa.js';
import { qaContextFor } from '../harvest/qa-db.js';

// Wave 2 (lane 13): instagram, pinterest, tiktok and the networks below publish through src/social/networks.js once
// a credential exists (`wired` stays false for them: they are held with "needs <names>" until then).
export const CHANNELS = [
  { key: 'facebook', label: 'Facebook Page', wired: true },
  { key: 'fb_group', label: 'Facebook group (needs an image)', wired: false },
  { key: 'instagram', label: 'Instagram', wired: false },
  { key: 'pinterest', label: 'Pinterest', wired: false },
  { key: 'tiktok', label: 'TikTok', wired: false },
  { key: 'gbp', label: 'Google Business Profile post via GoHighLevel (no phone number)', wired: true },
  { key: 'linkedin', label: 'LinkedIn', wired: false },
  { key: 'x', label: 'X', wired: false },
  { key: 'youtube', label: 'YouTube', wired: false },
  { key: 'threads', label: 'Threads', wired: false },
  { key: 'bluesky', label: 'Bluesky', wired: false },
  // GHL-274 (Batch S): posts into a RankHub community group instead of an outside network. Internal, so "wired";
  // compose refuses it unless CRM_SOCIAL_COMMUNITY is on, and the publish job writes the mem_posts row itself.
  { key: 'community', label: 'Community group (RankHub)', wired: true },
];

export function capsFromRules(pack = loadPack('social-posting-laws')) {
  const caps = {};
  for (const r of pack.rules) if (r.cap?.channel && r.cap.perDay) caps[r.cap.channel] = { perDay: Number(r.cap.perDay), rule: r.id, text: r.text };
  return caps;
}

const dayOf = (d) => new Date(d).toISOString().slice(0, 10);

/** Counts queued + published posts per (day, channel) for a project. */
export async function dayCounts(projectId, days = 14) {
  const rows = await q('SELECT channel, scheduled_at, published_at, status FROM social_posts WHERE project_id = ? AND status IN ("scheduled","published") AND COALESCE(scheduled_at, published_at) >= DATE_SUB(CURDATE(), INTERVAL 1 DAY) AND COALESCE(scheduled_at, published_at) < DATE_ADD(CURDATE(), INTERVAL ? DAY)', [projectId, days]);
  const out = {};
  for (const r of rows) {
    const k = dayOf(r.scheduled_at || r.published_at);
    out[k] = out[k] || {};
    out[k][r.channel] = (out[k][r.channel] || 0) + 1;
  }
  return out;
}

/** Calendar cells for the next `days` days: [{ key, posts: {channel: n}, over: [channel] }]. */
export function calendarCells(counts, caps, days = 14) {
  const cells = [];
  for (let i = 0; i < days; i++) {
    const key = dayOf(Date.now() + i * 86400000);
    const posts = counts[key] || {};
    cells.push({ key, posts, over: Object.keys(posts).filter((c) => caps[c] && posts[c] > caps[c].perDay) });
  }
  return cells;
}

/**
 * schedulePost({ workspaceId, projectId, channel, body, mediaUrl, scheduledAt, verified, allowOverCap })
 * -> { ok, id?, status?, reason?, failing?, cap? }. Blocked drafts are stored as drafts with the failing ids (never lost).
 */
export async function schedulePost({ workspaceId, projectId, channel, body, mediaUrl = null, scheduledAt = null, verified = false, allowOverCap = false, gbp = null }) {
  const ch = CHANNELS.some((c) => c.key === channel) ? channel : 'facebook';
  const text = String(body || '').trim().slice(0, 5000);
  if (!text) return { ok: false, reason: 'empty' };
  const media = String(mediaUrl || '').trim().slice(0, 1000) || null;
  let when = null;
  if (scheduledAt) {
    const s = String(scheduledAt);
    const d = new Date(s.length === 16 ? `${s}:00Z` : s);
    if (!Number.isNaN(d.getTime())) when = d;
  }
  const ctx = await qaContextFor({ projectId, workspaceId });
  const meta = ch === 'gbp' && gbp ? JSON.stringify({ gbpType: String(gbp.type || 'STANDARD').toUpperCase(), ctaType: gbp.ctaType || null, ctaUrl: gbp.ctaUrl || null, offer: gbp.offer || null, event: gbp.event || null }) : null;
  const gate = prePublishQA({ channel: ch, text, mediaUrl: media || '', profile: `project:${projectId}`, verified: { claims: !!verified }, postType: gbp?.type ? String(gbp.type).toLowerCase() : undefined, offer: gbp?.offer }, ctx);
  if (!gate.ok) {
    const r = await q('INSERT INTO social_posts (project_id, channel, body, media_url, scheduled_at, status, error) VALUES (?, ?, ?, ?, NULL, "draft", ?)', [projectId, ch, text, media, `blocked by publish gate: ${gate.failing.join(', ')}`.slice(0, 500)]);
    return { ok: false, reason: 'gate', id: r.insertId, failing: gate.failing, blocks: gate.blocks };
  }
  const caps = capsFromRules();
  if (when && caps[ch] && !allowOverCap) {
    const day = dayOf(when);
    const n = Number((await q('SELECT COUNT(*) AS n FROM social_posts WHERE project_id = ? AND channel = ? AND status IN ("scheduled","published") AND DATE(COALESCE(scheduled_at, published_at)) = ?', [projectId, ch, day]))[0]?.n || 0);
    if (n + 1 > caps[ch].perDay) return { ok: false, reason: 'cap', cap: { channel: ch, day, have: n, perDay: caps[ch].perDay, rule: caps[ch].rule } };
  }
  // Only the Facebook group stays a plan (no API posts to groups). Every other channel publishes through Meta, GoHighLevel or
  // src/social/networks.js, and says exactly what is missing when it is held.
  const note = ch === 'fb_group' ? `channel ${ch} is queued as a plan only; post it from the app (not wired yet)` : null;
  const r = await q('INSERT INTO social_posts (project_id, channel, body, media_url, scheduled_at, status, error, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [projectId, ch, text, media, when, when ? 'scheduled' : 'draft', note, meta]);
  return { ok: true, id: r.insertId, status: when ? 'scheduled' : 'draft' };
}

export const dayKey = dayOf;

/** Cap check for one channel on one day. Returns null when there is room, else { channel, day, have, perDay, rule }. */
export async function capBlock(projectId, channel, when, { caps = capsFromRules() } = {}) {
  if (!when || !caps[channel]) return null;
  const day = dayOf(when);
  const n = Number((await q('SELECT COUNT(*) AS n FROM social_posts WHERE project_id = ? AND channel = ? AND status IN ("scheduled","published") AND DATE(COALESCE(scheduled_at, published_at)) = ?', [projectId, channel, day]))[0]?.n || 0);
  return n + 1 > caps[channel].perDay ? { channel, day, have: n, perDay: caps[channel].perDay, rule: caps[channel].rule } : null;
}
