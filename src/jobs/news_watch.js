// news_watch job: Google News SERP (DataForSEO serp/google/news/live/advanced, $0.003)
// for a project's brand terms. New URLs land in `mentions`; the job re-schedules itself
// daily (chunked job pattern: done:false with next = +24h). When alert_settings has an
// email and SMTP is configured, new mentions go out as a digest.
import crypto from 'node:crypto';
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import { makeClient, isConfigured as dfsConfigured } from '../data/dataforseo.js';
import * as mail from '../integrations/mail.js';

export const deps = { http: undefined, mail: undefined };

export function brandTerms(project) {
  const name = String(project.name || '').replace(/\s*\(.*?\)\s*$/, '').trim();
  const terms = [];
  if (name) terms.push(`"${name}"`);
  if (project.domain) terms.push(project.domain);
  return [...new Set(terms)];
}

// G214: competitor brand terms (pr_competitor_terms) are checked by the same daily job; their mentions are
// stored under the competitor term, so the pages can split own vs competitor coverage by term.
export async function competitorTerms(projectId) {
  return (await q('SELECT term FROM pr_competitor_terms WHERE project_id = ? ORDER BY id', [projectId])).map((r) => r.term);
}

export async function watchedTerms(project) {
  return [...new Set([...brandTerms(project), ...(await competitorTerms(project.id))])];
}

export function urlHash(url) {
  return crypto.createHash('sha256').update(String(url)).digest('hex');
}

// Flattens news_search items and top_stories elements into { title, url, domain, snippet, timestamp }.
export function flattenNews(items = []) {
  const out = [];
  for (const it of items) {
    if (it.type === 'news_search' && it.url) out.push({ title: it.title, url: it.url, domain: it.domain, snippet: it.snippet, timestamp: it.timestamp });
    if (it.type === 'top_stories') for (const s of it.items || []) if (s.url) out.push({ title: s.title, url: s.url, domain: s.domain, snippet: null, timestamp: s.timestamp });
  }
  return out;
}

export async function scheduleFor(projectId, workspaceId) {
  return enqueue('news_watch', { key: `news:${projectId}`, projectId }, { workspaceId, dedupe: true });
}

registerJob('news_watch', async (job, { log = () => {} } = {}) => {
  const p = job.payload || {};
  const project = await one('SELECT p.*, w.plan AS ws_plan FROM projects p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?', [p.projectId]);
  if (!project) return { done: true, result: { error: 'project not found' } };
  const next = new Date(Date.now() + 24 * 3600 * 1000);
  if (!dfsConfigured()) return { done: false, payload: { ...p, lastResult: 'needs DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' }, next };

  const dfs = makeClient({ workspaceId: project.workspace_id, workspace: { id: project.workspace_id, plan: project.ws_plan } });
  let found = 0;
  let cost = 0;
  const fresh = [];
  const competitors = new Set(await competitorTerms(project.id));
  for (const term of await watchedTerms(project)) {
    try {
      const res = await dfs.call('serp/google/news/live/advanced', { keyword: term, location_code: project.location_code || 2840, language_code: 'en', depth: 10 }, { ttlDays: 1, http: deps.http });
      cost += res.cost || 0;
      for (const n of flattenNews(dfs.items(res))) {
        const r = await q('INSERT IGNORE INTO mentions (project_id, term, title, url, url_hash, domain, snippet, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [project.id, term, String(n.title || '').slice(0, 500), String(n.url).slice(0, 1000), urlHash(n.url), n.domain ? String(n.domain).replace(/^www\./, '').slice(0, 191) : null, n.snippet || null, n.timestamp ? new Date(n.timestamp) : null]);
        if (r.affectedRows) { found++; fresh.push({ ...n, competitor: competitors.has(term) }); }
      }
    } catch (e) {
      log('error', `news_watch ${project.id} "${term}": ${e.message}`);
    }
  }

  let digest = null;
  const alert = await one('SELECT * FROM alert_settings WHERE project_id = ?', [project.id]);
  const ownFresh = fresh.filter((n) => !n.competitor);
  if (ownFresh.length && alert?.email && alert.include_mentions && alert.frequency !== 'none') {
    const sender = deps.mail || mail;
    const lines = ownFresh.map((n) => `- ${n.title || n.url}\n  ${n.url}`).join('\n');
    const r = await sender.sendMail({ to: alert.email, subject: `${project.name}: ${ownFresh.length} new mention${ownFresh.length === 1 ? '' : 's'}`, text: `New Google News results for ${brandTerms(project).join(', ')}:\n\n${lines}\n` });
    digest = r.sent ? 'sent' : `not sent: ${r.reason}`;
    if (r.sent) await q('UPDATE alert_settings SET last_sent_at = NOW() WHERE project_id = ?', [project.id]);
  }
  return { done: false, payload: { ...p, lastRunAt: new Date().toISOString(), lastFound: found, lastCost: cost, digest }, next };
});
