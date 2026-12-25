// social_reco job (G107): every Monday, for each project with posts in the last 28 days, Claude reads OUR
// stored posts (social_posts: channel, status, when, length, media, the first 200 characters of each post)
// plus the counts computed here, and writes 3-5 recommendations for the coming week using only those
// figures. Gated: without ANTHROPIC_API_KEY a row is stored with the reason and no text (never a fake).
// RankHub never posts or messages anyone from this job; it only writes a note shown on Social > Dashboard.
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import * as claude from '../integrations/claude.js';

export const deps = { claude: undefined };

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function isoWeek(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const wk = Math.ceil(((t - y0) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(wk).padStart(2, '0')}`;
}

export function nextMonday5(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), 5, 0, 0));
  d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7));
  if (d.getTime() <= from.getTime()) d.setUTCDate(d.getUTCDate() + 7);
  return d;
}

// Facts computed from the stored posts; the model sees these and the excerpts, nothing else.
export function postFacts(posts) {
  const by = (f) => posts.reduce((m, p) => { const k = f(p); m[k] = (m[k] || 0) + 1; return m; }, {});
  const when = (p) => new Date(p.published_at || p.scheduled_at || p.created_at);
  const lens = posts.map((p) => String(p.body || '').length).sort((a, b) => a - b);
  return {
    posts: posts.length,
    byStatus: by((p) => p.status),
    byChannel: by((p) => p.channel),
    byWeekday: by((p) => DAYS[when(p).getUTCDay()]),
    byHourUtc: by((p) => String(when(p).getUTCHours()).padStart(2, '0')),
    withMedia: posts.filter((p) => p.media_url).length,
    medianLength: lens.length ? lens[Math.floor(lens.length / 2)] : null,
    failed: posts.filter((p) => p.status === 'failed').map((p) => String(p.error || '').slice(0, 120)).filter(Boolean).slice(0, 5),
  };
}

export function recoInput(project, facts, posts) {
  const lines = posts.slice(0, 40).map((p) => `- ${new Date(p.published_at || p.scheduled_at || p.created_at).toISOString().slice(0, 16).replace('T', ' ')} UTC | ${p.channel} | ${p.status}${p.media_url ? ' | media' : ''} | ${String(p.body || '').replace(/\s+/g, ' ').slice(0, 200)}`);
  return `Business: ${project.name} (${project.domain})\nWindow: last 28 days\nFacts (computed from our own post queue):\n${JSON.stringify(facts, null, 1)}\n\nPosts:\n${lines.join('\n')}`.slice(0, 9000);
}

export async function writeReco(project, { completeFn = deps.claude, week = isoWeek() } = {}) {
  const posts = await q('SELECT channel, body, media_url, status, error, scheduled_at, published_at, created_at FROM social_posts WHERE project_id = ? AND COALESCE(published_at, scheduled_at, created_at) >= (NOW() - INTERVAL 28 DAY) ORDER BY COALESCE(published_at, scheduled_at, created_at) DESC LIMIT 200', [project.id]);
  const facts = postFacts(posts);
  let body = null; let note = null; let model = null;
  const fn = completeFn || (claude.isConfigured() ? claude.complete : null);
  if (!posts.length) note = 'No posts in the last 28 days; nothing to read, so no recommendation was written.';
  else if (!fn) note = 'Needs ANTHROPIC_API_KEY; no recommendation is written without it.';
  else {
    const out = await fn({ system: 'You review a small business\'s own social media posts from the last 28 days and give 3 to 5 short, concrete recommendations for next week (cadence, timing, channel mix, format, gaps). Use ONLY the facts and posts given; quote counts exactly as given; never invent engagement, reach or follower numbers (none are provided). One line each, starting with a verb.', user: recoInput(project, facts, posts), maxTokens: 500 });
    body = String(out?.text ?? out ?? '').trim() || null;
    model = out?.model || null;
    if (!body) note = 'Claude returned no text.';
  }
  await q('INSERT INTO social_recommendations (project_id, week, posts_read, body, note, model) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE posts_read = VALUES(posts_read), body = VALUES(body), note = VALUES(note), model = VALUES(model), created_at = NOW()', [project.id, week, posts.length, body, note, model]);
  return { projectId: project.id, week, postsRead: posts.length, written: !!body, note };
}

registerJob('social_reco', async (job) => {
  const p = job.payload || {};
  const projects = p.projectId ? await q('SELECT id, name, domain FROM projects WHERE id = ?', [p.projectId]) : await q('SELECT DISTINCT pr.id, pr.name, pr.domain FROM projects pr JOIN social_posts sp ON sp.project_id = pr.id WHERE COALESCE(sp.published_at, sp.scheduled_at, sp.created_at) >= (NOW() - INTERVAL 28 DAY)');
  const results = [];
  for (const pr of projects) {
    try { results.push(await writeReco(pr)); } catch (e) { results.push({ projectId: pr.id, error: e.message }); }
  }
  if (p.once) return { done: true, result: results };
  return { done: false, payload: { ...p, last: { at: new Date().toISOString(), results } }, next: nextMonday5() };
});

export async function ensureSocialReco() {
  const existing = await one('SELECT id FROM jobs WHERE type = "social_reco" AND state IN ("queued","running") AND JSON_EXTRACT(payload, "$.key") = "social-reco" LIMIT 1');
  if (existing) return existing.id;
  return enqueue('social_reco', { key: 'social-reco' }, { runAfter: nextMonday5(), dedupe: true });
}
