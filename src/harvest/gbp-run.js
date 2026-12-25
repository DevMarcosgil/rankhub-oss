// GBP audit runner: an explicit Run creates a gbp_audits row and a `gbp_audit` job. The job posts the
// DataForSEO tasks (my_business_info live; reviews and my_business_updates are queue-only endpoints),
// polls them, fetches the profile website ourselves, scores, and stores the result. Same-day repeats
// hit the DataForSEO api_cache (ttl 1 day) at $0. Cost is summed from the responses, never guessed.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { registerJob, enqueue } from '../jobs.js';
import { call as dfsCall } from '../data/dataforseo.js';
import { getPage } from './fetcher.js';
import { scoreGbpAudit, siteFacts } from './gbp-audit.js';
import { fetchAuditExtras } from './gbp-extras.js';
import { recordGbpSnapshot } from '../engines/gbp-monitor.js';

export const gbpDeps = { call: dfsCall, fetch: (...a) => globalThis.fetch(...a), taskGet: null };
const LIVE = 'https://api.dataforseo.com/v3/';
const MAX_POLLS = 24; // about 2 minutes apart on the 15-minute tick plus the 1-minute re-runs below

async function taskGetDefault(base, id) {
  const auth = 'Basic ' + Buffer.from(`${config.dataforseo.login}:${config.dataforseo.password}`).toString('base64');
  const res = await gbpDeps.fetch(`${LIVE}${base}/${encodeURIComponent(id)}`, { headers: { Authorization: auth } });
  const json = await res.json();
  const t = json?.tasks?.[0];
  if (!t) return { ready: false };
  if (t.status_code === 40601 || t.status_code === 40602) return { ready: false };
  if (t.status_code === 20000) return { ready: true, result: t.result || [] };
  if (t.status_code === 40102) return { ready: true, result: [], noResults: true };
  return { ready: true, error: `task ${t.status_code}: ${t.status_message}` };
}

const parse = (v, d = null) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

/** Creates the run and queues the job. Returns the audit id. Dedupes on an audit still in flight for the cid. */
export async function startGbpAudit({ workspaceId, cid, label = null, locationCode = 2840, monitorProjectId = null, llmCheck = false }) {
  const c = String(cid || '').replace(/\D/g, '');
  if (!c) throw new Error('A CID is required.');
  const live = await one('SELECT id FROM gbp_audits WHERE cid = ? AND state IN ("queued","collecting") AND (workspace_id <=> ?) ORDER BY id DESC LIMIT 1', [c, workspaceId]);
  if (live) {
    if (Number(monitorProjectId) > 0) await q('UPDATE gbp_audits SET raw = JSON_SET(COALESCE(raw, JSON_OBJECT()), "$.monitorProjectId", ?) WHERE id = ? AND (workspace_id <=> ?)', [Number(monitorProjectId), live.id, workspaceId]);
    return live.id;
  }
  const raw = { locationCode };
  if (llmCheck) raw.llmCheck = true; // P-H1 LLM Mentions adds ~$0.12; opt-in per run (GBP Optimizer sets it)
  if (Number(monitorProjectId) > 0) raw.monitorProjectId = Number(monitorProjectId);
  const r = await q('INSERT INTO gbp_audits (workspace_id, cid, label, state, raw) VALUES (?, ?, ?, "queued", ?)', [workspaceId, c, label, JSON.stringify(raw)]);
  await enqueue('gbp_audit', { key: `gbp:${r.insertId}`, auditId: r.insertId }, { workspaceId });
  return r.insertId;
}

export async function latestAudit(cid, workspaceId = undefined) {
  const c = String(cid || '').replace(/\D/g, '');
  const row = workspaceId === undefined ? await one('SELECT * FROM gbp_audits WHERE cid = ? ORDER BY id DESC LIMIT 1', [c]) : await one('SELECT * FROM gbp_audits WHERE cid = ? AND (workspace_id <=> ?) ORDER BY id DESC LIMIT 1', [c, workspaceId]);
  return row ? { ...row, raw: parse(row.raw, {}), result: parse(row.result, null), ageSeconds: null } : null;
}

async function fail(id, message) {
  await q('UPDATE gbp_audits SET state = "error", finished_at = NOW(), error = ? WHERE id = ?', [String(message).slice(0, 480), id]);
  return { done: true, result: { error: String(message) } };
}

registerJob('gbp_audit', async (job) => {
  const { auditId } = job.payload;
  const row = await one('SELECT * FROM gbp_audits WHERE id = ?', [auditId]);
  if (!row) return { done: true, result: { error: 'audit row missing' } };
  if (row.state === 'done' || row.state === 'error') return { done: true, result: { state: row.state } };
  const raw = parse(row.raw, {});
  const workspace = row.workspace_id ? await one('SELECT id, plan FROM workspaces WHERE id = ?', [row.workspace_id]) : null;
  const ctx = { workspaceId: row.workspace_id, workspace: workspace || { plan: 'internal' } };
  const kw = { keyword: `cid:${row.cid}`, location_code: raw.locationCode || 2840, language_code: 'en' };
  try {
    if (!raw.tasks) {
      const cost = { info: 0, reviews: 0, updates: 0 };
      const info = await gbpDeps.call('business_data/google/my_business_info/live', kw, { ...ctx, ttlDays: 1 });
      cost.info = info.cost || 0;
      raw.info = (info.result?.[0]?.items || []).find((x) => x.type === 'google_business_info') || null;
      if (!raw.info) return fail(auditId, info.noResults ? `Google returned no business for cid ${row.cid}.` : 'No google_business_info item in the response.');
      const rev = await gbpDeps.call('business_data/google/reviews/task_post', { ...kw, depth: 20, sort_by: 'newest' }, { ...ctx, ttlDays: 1 });
      const upd = await gbpDeps.call('business_data/google/my_business_updates/task_post', { ...kw }, { ...ctx, ttlDays: 1 });
      cost.reviews = rev.cost || 0; cost.updates = upd.cost || 0;
      raw.tasks = { reviews: rev.raw?.tasks?.[0]?.id || null, updates: upd.raw?.tasks?.[0]?.id || null };
      raw.cost = cost; raw.cached = { info: !!info.cached, reviews: !!rev.cached, updates: !!upd.cached };
      const total = cost.info + cost.reviews + cost.updates;
      await q('UPDATE gbp_audits SET state = "collecting", raw = ?, cost_usd = ? WHERE id = ?', [JSON.stringify(raw), total, auditId]);
      return { done: false, next: new Date(Date.now() + 60 * 1000), payload: { ...job.payload, polls: 0 } };
    }
    // poll
    const polls = (job.payload.polls || 0) + 1;
    const get = gbpDeps.taskGet || taskGetDefault;
    if (raw.tasks.reviews && !raw.reviewsResult) { const r = await get('business_data/google/reviews/task_get', raw.tasks.reviews); if (r.ready) { raw.reviewsResult = r.error ? { error: r.error } : { items: r.result?.[0]?.items || [], reviews_count: r.result?.[0]?.reviews_count ?? null }; } }
    if (raw.tasks.updates && !raw.updatesResult) { const r = await get('business_data/google/my_business_updates/task_get', raw.tasks.updates); if (r.ready) { raw.updatesResult = r.error ? { error: r.error } : { items: r.result?.[0]?.items || [] }; } }
    const done = (!raw.tasks.reviews || raw.reviewsResult) && (!raw.tasks.updates || raw.updatesResult);
    if (!done && polls < MAX_POLLS) {
      await q('UPDATE gbp_audits SET raw = ? WHERE id = ?', [JSON.stringify(raw), auditId]);
      return { done: false, next: new Date(Date.now() + 90 * 1000), payload: { ...job.payload, polls } };
    }
    // score
    let page = null;
    if (raw.info?.url) page = await getPage(raw.info.url, { fetch: gbpDeps.fetch, timeoutMs: 9000 });
    const reviews = raw.reviewsResult && !raw.reviewsResult.error ? raw.reviewsResult : null;
    const updates = raw.updatesResult && !raw.updatesResult.error ? raw.updatesResult.items : null;
    const site = siteFacts(page, raw.info);
    // Extras: P-F citations, P-G local pack + competitor board, P-H1 LLM visibility (opt-in).
    // A failed feed degrades to null and its checks read "not measured"; it never fails the audit.
    raw.info.cid ??= row.cid;
    const prevRow = await one('SELECT result FROM gbp_audits WHERE cid = ? AND state = "done" AND id < ? AND (workspace_id = ? OR (workspace_id IS NULL AND ? IS NULL)) ORDER BY id DESC LIMIT 1', [row.cid, auditId, row.workspace_id, row.workspace_id]);
    const prevPack = parse(prevRow?.result, null)?.extras?.localPack || null;
    const extras = await fetchAuditExtras(gbpDeps, raw.info, { locationCode: raw.locationCode || 2840, llm: !!raw.llmCheck, prevGrid: prevPack ? { inTop3: prevPack.inTop3, ourRank: prevPack.ourRank } : null });
    if (extras.cost) await q('UPDATE gbp_audits SET cost_usd = COALESCE(cost_usd, 0) + ? WHERE id = ? AND (workspace_id = ? OR (workspace_id IS NULL AND ? IS NULL))', [extras.cost, auditId, row.workspace_id, row.workspace_id]);
    const result = scoreGbpAudit({ info: raw.info, updates, reviews, site, extras });
    result.partial = !done; result.polls = polls; result.errors = [raw.reviewsResult?.error, raw.updatesResult?.error].filter(Boolean);
    const monitorProjectId = Number(raw.monitorProjectId) || 0;
    if (monitorProjectId) {
      const monitoredProject = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [monitorProjectId, row.workspace_id]);
      if (monitoredProject) {
        const infoCost = Number(raw.cost?.info) || 0;
        const snapshot = await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [monitorProjectId, JSON.stringify({ profile: raw.info, keyword: `cid:${row.cid}`, cost: infoCost, source: 'Harvest GBP audit' })]);
        await recordGbpSnapshot({ projectId: monitorProjectId, profile: raw.info, source: 'harvest', gbpSnapshotId: snapshot.insertId, cost: infoCost });
      }
    }
    // keep the row small: drop full review text after scoring but keep what the reply drafts need
    raw.reviewsForReplies = (reviews?.items || []).filter((r) => !r.owner_answer).slice(0, 8).map((r) => ({ review_id: r.review_id, author: r.profile_name, rating: r.rating?.value ?? null, text: String(r.review_text || '').slice(0, 600), when: r.timestamp || null }));
    delete raw.reviewsResult; delete raw.updatesResult; raw.info = { title: raw.info.title, cid: raw.info.cid, url: raw.info.url };
    await q('UPDATE gbp_audits SET state = "done", finished_at = NOW(), result = ?, raw = ? WHERE id = ?', [JSON.stringify(result), JSON.stringify(raw), auditId]);
    return { done: true, result: { score: result.score } };
  } catch (e) {
    if (e.code === 'needs_credentials' || e.code === 'cap_reached') return fail(auditId, e.message);
    // Anything else is retried by the queue (5 minutes, 5 attempts); keep the message visible on the page meanwhile.
    await q('UPDATE gbp_audits SET error = ? WHERE id = ?', [`attempt ${job.attempts || 1}: ${String(e.message).slice(0, 400)}`, auditId]);
    throw e;
  }
});
