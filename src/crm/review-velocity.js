// G-07 Review velocity engine: the automated half of Reputation, behind CRM_REVIEW_VELOCITY (default off).
// Two jobs, both draft-side only:
//   1. Auto-ask: a field job that reaches Completed or Paid earns its customer ONE review ask, planned
//      through the existing planRequests path (source 'velocity-auto', tagged with the job). planRequests
//      plans; the existing crm_review_request_due worker later DRAFTS the message in the conversation.
//      This engine never sends anything — outbound sends stay behind the existing gates, by design.
//      Personalization is the existing {{job.description}} merge field (the contact's latest field job),
//      under the house rule: the ask says "a repair" and names the job done.
//   2. Threshold alert: when the project's average rating (the same rows overview() counts: own
//      crm_reviews plus fetched Google reviews) drops under the workspace threshold — 4.5 stars by
//      default, because 31% of consumers require >=4.5 and 68% require >=4.0 (BrightLocal LCRS 2026) —
//      with at least the minimum review count, one alert row opens per month and an activity line is
//      written. Recovery resolves the open alert. No message is sent for an alert either.
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { config } from '../config.js';
import { fail } from './store.js';
import { settings, planRequests, overview } from './reputation.js';

export const VELOCITY_JOB = 'crm_review_velocity_daily';
export const RATING_ALERT_THRESHOLD = 4.5;
export const MIN_REVIEWS_FOR_ALERT = 5;
export const AUTO_ASK_STATUSES = ['Completed', 'Paid'];
const DAY_MS = 86400000;

export const velocityOn = () => !!config.crm?.reviewVelocity;

// ---------- pure ----------
const atMs = (v) => (v instanceof Date ? v.getTime() : new Date(v).getTime());
const round2 = (n) => Math.round(n * 100) / 100;

// Reviews and asks in the last 30 days against the 30 before. reviews: [{rating, at}], requests: [{at, status}].
export function computeVelocity({ reviews = [], requests = [], now = Date.now() } = {}) {
  const inWin = (t, from, to) => t > from && t <= to;
  const last = reviews.filter((r) => inWin(atMs(r.at), now - 30 * DAY_MS, now));
  const prev = reviews.filter((r) => inWin(atMs(r.at), now - 60 * DAY_MS, now - 30 * DAY_MS));
  const asks = requests.filter((r) => inWin(atMs(r.at), now - 30 * DAY_MS, now) && r.status !== 'cancelled');
  const sum = (rows) => rows.reduce((a, r) => a + Number(r.rating || 0), 0);
  return {
    reviews30: last.length,
    reviewsPrev30: prev.length,
    average30: last.length ? round2(sum(last) / last.length) : null,
    perWeek: Math.round((last.length / (30 / 7)) * 10) / 10,
    asks30: asks.length,
    conversion30: asks.length ? round2(last.length / asks.length) : null,
  };
}

// The threshold rule, in one place: strictly under the threshold, and only once there are enough
// reviews for the average to mean anything.
export function ratingAlertState({ average, total, threshold = RATING_ALERT_THRESHOLD, minReviews = MIN_REVIEWS_FOR_ALERT } = {}) {
  if (average == null || !Number.isFinite(Number(average))) return { alert: false, reason: 'no reviews yet' };
  if (Number(total) < Number(minReviews)) return { alert: false, reason: `only ${Number(total) || 0} review(s); ${minReviews} needed to judge` };
  if (Number(average) < Number(threshold)) return { alert: true, reason: `average ${round2(Number(average))} is under ${threshold}` };
  return { alert: false, reason: `average ${round2(Number(average))} is at or over ${threshold}` };
}

// The words the ask uses for the work: the job's own description. A blank description — or the bare
// trade label "roof repair", which the house rule bans from asks — falls back to "a repair".
export function jobAskLabel(job) {
  const d = String(job?.description || '').trim().replace(/\s+/g, ' ');
  if (!d || /^roof repair$/i.test(d)) return 'a repair';
  return d;
}

// ---------- settings ----------
async function velocitySettings(scope) {
  const cfg = await settings(scope);
  return {
    autoAsk: Number(cfg.velocity_auto_ask ?? 1) !== 0,
    threshold: Number(cfg.velocity_alert_threshold ?? RATING_ALERT_THRESHOLD) || RATING_ALERT_THRESHOLD,
    minReviews: Number(cfg.velocity_min_reviews ?? MIN_REVIEWS_FOR_ALERT) || MIN_REVIEWS_FOR_ALERT,
  };
}
export async function saveVelocitySettings(scope, input) {
  if (!velocityOn()) fail(404, 'Review velocity is not enabled on this install');
  await settings(scope); // the row must exist before it is updated
  const threshold = Number(input.velocity_alert_threshold ?? RATING_ALERT_THRESHOLD);
  if (!Number.isFinite(threshold) || threshold < 3 || threshold > 5) fail(400, 'Alert threshold must be 3.0-5.0 stars');
  const minReviews = Number(input.velocity_min_reviews ?? MIN_REVIEWS_FOR_ALERT);
  if (!Number.isInteger(minReviews) || minReviews < 1 || minReviews > 100) fail(400, 'Minimum reviews must be 1-100');
  const autoAsk = ['1', 'true', 'on'].includes(String(input.velocity_auto_ask ?? '1')) ? 1 : 0;
  await q('UPDATE crm_review_settings SET velocity_auto_ask=?, velocity_alert_threshold=?, velocity_min_reviews=?, updated_at=CURRENT_TIMESTAMP(3) WHERE project_id=? AND workspace_id=?',
    [autoAsk, Math.round(threshold * 100) / 100, minReviews, scope.projectId, scope.workspaceId]);
  return { saved: true, autoAsk: !!autoAsk, threshold: Math.round(threshold * 100) / 100, minReviews };
}

// ---------- auto-ask ----------
// One planned ask per finished job. A job is skipped when it has no customer, when that customer has
// already left a review here, or when an ask for this job already exists; planRequests itself skips a
// customer with another ask still open. Newest completions first, capped per pass.
export async function autoAskForJobs(scope, { limit = 100 } = {}) {
  if (!velocityOn()) return { skipped: 'flag-off', planned: 0 };
  const vs = await velocitySettings(scope);
  if (!vs.autoAsk) return { skipped: 'auto-ask-off', planned: 0 };
  const jobs = await q(`SELECT j.id, j.contact_id, j.description FROM field_jobs j
    WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL AND j.contact_id IS NOT NULL
      AND j.status IN (${AUTO_ASK_STATUSES.map(() => '?').join(',')})
      AND (j.date_completed IS NULL OR j.date_completed >= DATE_SUB(CURDATE(), INTERVAL 90 DAY))
      AND NOT EXISTS (SELECT 1 FROM crm_review_requests r WHERE r.workspace_id=j.workspace_id AND r.project_id=j.project_id AND r.field_job_id=j.id AND r.kind='review')
      AND NOT EXISTS (SELECT 1 FROM crm_reviews v WHERE v.workspace_id=j.workspace_id AND v.project_id=j.project_id AND v.contact_id=j.contact_id)
    ORDER BY (j.date_completed IS NULL), j.date_completed DESC, j.id DESC LIMIT ${Math.max(1, Math.min(500, Number(limit) || 100))}`,
    [scope.workspaceId, scope.projectId, ...AUTO_ASK_STATUSES]);
  let planned = 0; let skipped = 0;
  for (const j of jobs) {
    try {
      const out = await planRequests(scope, { contact_ids: [Number(j.contact_id)], source: 'velocity-auto', field_job_id: Number(j.id) });
      planned += out.planned; skipped += out.skipped;
    } catch (e) {
      if (e?.crm) { skipped++; continue; } // e.g. no review link set yet: the next pass retries
      throw e;
    }
  }
  return { planned, skipped, jobs: jobs.length };
}

// ---------- threshold alerts ----------
export async function evaluateAlerts(scope, { now = new Date() } = {}) {
  if (!velocityOn()) return { skipped: 'flag-off', created: 0, resolved: 0, alert: null };
  const vs = await velocitySettings(scope);
  const ov = await overview(scope);
  const state = ratingAlertState({ average: ov.average, total: ov.total, threshold: vs.threshold, minReviews: vs.minReviews });
  let created = 0; let resolved = 0; let alert = null;
  if (state.alert) {
    const month = (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 7);
    const dedupeKey = `rating_below:${month}`;
    const ins = await q('INSERT IGNORE INTO crm_review_velocity_alerts (workspace_id, project_id, kind, average, review_count, threshold, dedupe_key) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, 'rating_below', ov.average, ov.total, vs.threshold, dedupeKey]);
    created = ins.affectedRows ? 1 : 0;
    alert = { average: ov.average, total: ov.total, threshold: vs.threshold, dedupeKey };
    if (created) {
      await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,?,?,?)',
        [scope.workspaceId, scope.projectId, 'review_velocity.alert', null, `Average rating ${ov.average} is under ${vs.threshold} stars across ${ov.total} reviews (BrightLocal 2026: 31% of consumers require 4.5+).`]).catch(() => {});
    }
  } else {
    const r = await q("UPDATE crm_review_velocity_alerts SET status='resolved', resolved_at=CURRENT_TIMESTAMP(3) WHERE workspace_id=? AND project_id=? AND status='open'",
      [scope.workspaceId, scope.projectId]);
    resolved = r.affectedRows || 0;
  }
  return { created, resolved, alert, state };
}

export async function listAlerts(scope, { onlyOpen = true } = {}) {
  return q(`SELECT * FROM crm_review_velocity_alerts WHERE workspace_id=? AND project_id=?${onlyOpen ? " AND status='open'" : ''} ORDER BY id DESC LIMIT 50`,
    [scope.workspaceId, scope.projectId]);
}

// ---------- the pass + the report ----------
export async function runVelocityPass(scope, opts = {}) {
  if (!velocityOn()) return { skipped: 'flag-off', autoAsk: { planned: 0 }, alerts: { created: 0, resolved: 0 } };
  const autoAsk = await autoAskForJobs(scope, opts);
  const alerts = await evaluateAlerts(scope, opts);
  return { autoAsk, alerts };
}

export async function velocityReport(scope, { now = Date.now() } = {}) {
  const vs = await velocitySettings(scope);
  const ov = await overview(scope);
  const own = await q("SELECT rating, reviewed_at AS at FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' AND reviewed_at >= DATE_SUB(CURDATE(), INTERVAL 60 DAY)", [scope.workspaceId, scope.projectId]);
  const google = await q('SELECT rating, review_time AS at FROM reviews WHERE project_id=? AND rating IS NOT NULL AND review_time >= DATE_SUB(CURDATE(), INTERVAL 60 DAY)', [scope.projectId]).catch(() => []);
  const reqs = await q('SELECT created_at AS at, status FROM crm_review_requests WHERE workspace_id=? AND project_id=? AND created_at >= DATE_SUB(NOW(), INTERVAL 60 DAY)', [scope.workspaceId, scope.projectId]);
  const v = computeVelocity({ reviews: [...own, ...google].map((r) => ({ rating: r.rating, at: r.at })), requests: reqs, now });
  const openAlerts = velocityOn() ? await listAlerts(scope) : [];
  const state = ratingAlertState({ average: ov.average, total: ov.total, threshold: vs.threshold, minReviews: vs.minReviews });
  return {
    enabled: velocityOn(),
    autoAsk: vs.autoAsk, threshold: vs.threshold, minReviews: vs.minReviews,
    total: ov.total, average: ov.average, byMonth: ov.byMonth, requests: ov.requests,
    ...v, alertActive: state.alert, alertReason: state.reason, openAlerts,
  };
}

// ---------- scheduling ----------
// One deduped pass per project per UTC day, only for projects that have review settings (i.e. have
// opened Reputation) and only while the flag is on. Called from the worker scheduler.
export async function ensureReviewVelocityJobs({ now = Date.now() } = {}) {
  if (!velocityOn()) return 0;
  const rows = await q('SELECT DISTINCT workspace_id, project_id FROM crm_review_settings WHERE workspace_id > 0 AND project_id > 0 AND velocity_auto_ask=1 LIMIT 500').catch(() => []);
  const day = new Date(now).toISOString().slice(0, 10);
  for (const r of rows) await enqueue(VELOCITY_JOB, { key: `velocity:${r.project_id}:${day}`, projectId: Number(r.project_id) }, { workspaceId: r.workspace_id, dedupe: true });
  return rows.length;
}
registerJob(VELOCITY_JOB, async (job) => ({
  done: true,
  result: await runVelocityPass({ workspaceId: job.workspace_id, projectId: Number(job.payload.projectId), userId: null }),
}));
