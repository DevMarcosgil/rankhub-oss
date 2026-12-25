// Site Audit "send to a webhook" (SEO lane S5, spec row "Send issue to a task", the non-CRM half). A project owner or
// admin adds one or more outgoing webhook URLs (a Zapier / Make / GoHighLevel / Trello catch hook, or their own server);
// the issue drawer then offers "Send to webhook". Nothing is sent until an endpoint exists and a person presses the
// button (or "Send a test"): there is no automatic or scheduled push, and no new third-party credential: the receiver's
// URL is the only thing stored, plus a signing secret RankHub makes.
//
// Transport is the CRM webhook transport (src/crm/webhooks.js), unchanged: HMAC-SHA256 body signature in
// X-RankHub-Signature: sha256=<hex> (the receiver recomputes it with the secret), SSRF guard (http(s) only, no
// credentials in the URL, every DNS answer public, the socket connects to the address that was checked, no redirects),
// 10 s timeout, 4 attempts (1 + retries after 1, 5 and 25 minutes) through the job queue, one audit_webhook_deliveries
// row per attempt. The payload carries the rule, the affected URLs and plain text for a card or task title/description;
// it never carries internal columns, secrets, prices or customer data.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { config } from '../config.js';
import { checkUrl, newSecret, postSigned, backoffAfter } from '../crm/webhooks.js';
import { ruleById } from './rules.js';
import { taskTextFor } from './audit-tasks.js';

export const AUDIT_WEBHOOK_JOB = 'audit_webhook_deliver';
export const MAX_ENDPOINTS = 5;
export const EVENT_ISSUE = 'site_audit.issue';
export const EVENT_TEST = 'site_audit.test';
const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex');
const bad = (status, message) => { const e = new Error(message); e.status = status; return e; };

const shape = (r) => ({ id: Number(r.id), name: r.name || '', url: r.url, hint: String(r.secret || '').slice(-6), active: !!Number(r.active), created_at: r.created_at });

export async function listEndpoints(scope) {
  return (await q('SELECT id, name, url, secret, active, created_at FROM audit_webhook_endpoints WHERE workspace_id = ? AND project_id = ? ORDER BY id LIMIT 20', [scope.workspaceId, scope.projectId])).map(shape);
}

// Returns { id, secret }: the secret is shown to the person once (the page tells them to copy it) and never listed again.
export async function createEndpoint(scope, { name = '', url = '' } = {}) {
  let u;
  try { u = checkUrl(url); } catch (e) { throw bad(400, e.message); }
  const n = await one('SELECT COUNT(*) AS n FROM audit_webhook_endpoints WHERE workspace_id = ? AND project_id = ?', [scope.workspaceId, scope.projectId]);
  if (Number(n.n) >= MAX_ENDPOINTS) throw bad(400, `Use up to ${MAX_ENDPOINTS} webhook endpoints per project.`);
  const secret = newSecret();
  const label = String(name || '').trim().slice(0, 80) || u.hostname;
  const r = await q('INSERT INTO audit_webhook_endpoints (workspace_id, project_id, name, url, secret, created_by) VALUES (?, ?, ?, ?, ?, ?)', [scope.workspaceId, scope.projectId, label, u.toString().slice(0, 500), secret, scope.userId ?? null]);
  return { id: Number(r.insertId), secret, name: label };
}

async function owned(scope, id) {
  const row = await one('SELECT * FROM audit_webhook_endpoints WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!row) throw bad(404, 'Webhook not found.');
  return row;
}
export async function setActive(scope, id, active) {
  const row = await owned(scope, id);
  await q('UPDATE audit_webhook_endpoints SET active = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [active ? 1 : 0, row.id, scope.workspaceId, scope.projectId]);
  return Number(row.id);
}
export async function rotateSecret(scope, id) {
  const row = await owned(scope, id);
  const secret = newSecret();
  await q('UPDATE audit_webhook_endpoints SET secret = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [secret, row.id, scope.workspaceId, scope.projectId]);
  return { id: Number(row.id), secret };
}
export async function removeEndpoint(scope, id) {
  const row = await owned(scope, id);
  await q('DELETE FROM audit_webhook_endpoints WHERE id = ? AND workspace_id = ? AND project_id = ?', [row.id, scope.workspaceId, scope.projectId]);
  return Number(row.id);
}
export async function recentDeliveries(scope, limit = 20) {
  return q(`SELECT d.id, e.name AS endpoint, d.event, d.rule_id, d.attempt, d.status, d.status_code, d.ms, d.error, d.created_at FROM audit_webhook_deliveries d LEFT JOIN audit_webhook_endpoints e ON e.id = d.endpoint_id WHERE d.workspace_id = ? AND d.project_id = ? ORDER BY d.id DESC LIMIT ${Math.max(1, Math.min(100, Number(limit) || 20))}`, [scope.workspaceId, scope.projectId]);
}

// The JSON a receiver gets. `title` and `description` are ready to drop into a card, task or ticket.
export function issueBody({ rule, issues, project, crawl, key, at = new Date() }) {
  const text = taskTextFor(rule, issues, { domain: project?.domain, crawlId: crawl?.id });
  const urls = [...new Set(issues.map((i) => i.url))];
  return {
    id: key,
    event: EVENT_ISSUE,
    version: 1,
    created_at: at.toISOString(),
    project: { id: Number(project?.id), domain: project?.domain || '' },
    crawl: { id: Number(crawl?.id), finished_at: crawl?.finished_at ? new Date(crawl.finished_at).toISOString() : null },
    issue: { rule_id: rule.id, title: rule.title, severity: rule.severity, why: rule.why, how_to_fix: rule.fix, affected_count: urls.length, affected: issues.slice(0, 25).map((i) => ({ url: i.url, detail: i.detail ? String(i.detail).slice(0, 200) : '' })) },
    title: text.title,
    description: text.description,
    link: `${config.appUrl}/seo/site-audit?project=${project?.id}`,
  };
}
export function testBody({ project, key, at = new Date() }) {
  return { id: key, event: EVENT_TEST, version: 1, created_at: at.toISOString(), project: { id: Number(project?.id), domain: project?.domain || '' }, title: 'RankHub Site Audit test', description: 'Test delivery from RankHub. No action needed.', link: `${config.appUrl}/seo/site-audit?project=${project?.id}` };
}

const deliveryKey = () => `aw_${crypto.randomBytes(12).toString('hex')}`;
async function queue(scope, endpoint, event, ruleId, body, dedupeKey) {
  const key = body.id;
  return enqueue(AUDIT_WEBHOOK_JOB, { key: dedupeKey || key, deliveryKey: key, endpointId: Number(endpoint.id), event, ruleId: ruleId || null, body: JSON.stringify(body), attempt: 1, projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: !!dedupeKey });
}

// Sends one issue (a rule, optionally one URL) from the latest finished crawl to every active endpoint. Returns
// { sent, endpoints } or throws an error with .status for a person-readable refusal.
export async function sendIssue(scope, { ruleId, url = null } = {}) {
  const rule = ruleById(ruleId);
  if (!rule) throw bad(400, 'Unknown audit rule.');
  const endpoints = await q('SELECT id FROM audit_webhook_endpoints WHERE workspace_id = ? AND project_id = ? AND active = 1 ORDER BY id', [scope.workspaceId, scope.projectId]);
  if (!endpoints.length) throw bad(400, 'No active webhook is set up for this project. Add one under "Send issues to a webhook".');
  const crawl = await one('SELECT id, finished_at FROM crawls WHERE workspace_id = ? AND project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId]);
  if (!crawl) throw bad(404, 'No finished crawl yet.');
  const issues = await q('SELECT url, detail FROM crawl_issues WHERE crawl_id = ? AND rule_id = ?' + (url ? ' AND url = ?' : '') + ' ORDER BY url LIMIT 25', url ? [crawl.id, rule.id, url] : [crawl.id, rule.id]);
  if (!issues.length) throw bad(404, 'That issue is not in the latest crawl.');
  const project = await one('SELECT id, domain FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]);
  for (const e of endpoints) {
    // A double click while the first send is still queued is one delivery (dedupe key); sending again later is a new one.
    const body = issueBody({ rule, issues, project, crawl, key: deliveryKey() });
    await queue(scope, e, EVENT_ISSUE, rule.id, body, `auditwh:${e.id}:${crawl.id}:${rule.id}:${sha(url || '')}`);
  }
  return { sent: endpoints.length, rule };
}

export async function sendTest(scope, id) {
  const row = await owned(scope, id);
  const project = await one('SELECT id, domain FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]);
  await queue(scope, row, EVENT_TEST, null, testBody({ project, key: deliveryKey() }), null);
  return Number(row.id);
}

// ---------- delivery job ----------
// payload: { key, deliveryKey, endpointId, event, ruleId, body (string), attempt, projectId }
export async function deliver(job, { post = postSigned } = {}) {
  const p = job.payload || {};
  const attempt = Math.max(1, Number(p.attempt) || 1);
  const ep = await one('SELECT * FROM audit_webhook_endpoints WHERE id = ? AND workspace_id = ?', [Number(p.endpointId) || 0, job.workspace_id]);
  const log = (r, status) => q('INSERT IGNORE INTO audit_webhook_deliveries (workspace_id, project_id, endpoint_id, delivery_key, event, rule_id, attempt, status, status_code, ms, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [job.workspace_id, ep?.project_id ?? (Number(p.projectId) || 0), Number(p.endpointId) || 0, String(p.deliveryKey || '').slice(0, 80), String(p.event || '').slice(0, 48), p.ruleId ? String(p.ruleId).slice(0, 64) : null, attempt, status, r.statusCode ?? null, r.ms ?? null, String(r.error || '').slice(0, 500) || null]);
  if (!ep || !Number(ep.active)) { await log({ error: ep ? 'Endpoint is turned off' : 'Endpoint was removed' }, 'skipped'); return { done: true, result: { skipped: true } }; }
  const r = await post({ url: ep.url, secret: ep.secret, body: String(p.body || '{}'), deliveryKey: String(p.deliveryKey || ''), event: String(p.event || '') });
  const wait = r.ok ? null : backoffAfter(attempt);
  await log(r, r.ok ? 'ok' : wait ? 'retrying' : 'failed');
  if (r.ok || wait == null) return { done: true, result: { ok: !!r.ok, attempt, statusCode: r.statusCode ?? null } };
  const next = new Date(Date.now() + wait * 1000).toISOString().slice(0, 19).replace('T', ' ');
  return { done: false, next, payload: { ...p, attempt: attempt + 1 } };
}
registerJob(AUDIT_WEBHOOK_JOB, (job) => deliver(job));
