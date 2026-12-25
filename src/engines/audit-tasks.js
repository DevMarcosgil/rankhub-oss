// Site Audit issue -> CRM task (lane S1, spec row #7). Reuses the CRM task engine (createTaskFull), so the task shows in
// /crm/tasks, can be assigned, and notifies the assignee like any other follow-up.
//
// A CRM task hangs off a contact, and an audit issue has none. One archived internal contact per project (source
// 'seo_audit', name "Website SEO (RankHub)") carries them: archived, so it never appears in contact lists, lead counts or
// pipelines, while the task list still shows its name. Created with a plain INSERT, not the contact engine, on purpose:
// the contact engine fires "new contact" workflows and events, and this is not a lead.
//
// One open task per project + rule + URL (or per rule when no URL is given); asking again returns the existing task.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { createTaskFull } from '../crm/tasks-extra.js';
import { ruleById } from './rules.js';

export const AUDIT_CONTACT_NAME = 'Website SEO (RankHub)';
const sha = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex');

export async function ensureAuditContact(scope) {
  const hit = await one('SELECT id FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND source = "seo_audit" AND deleted_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId]);
  if (hit) return Number(hit.id);
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, company, source, archived_at) VALUES (?, ?, ?, ?, "seo_audit", NOW())', [scope.workspaceId, scope.projectId, AUDIT_CONTACT_NAME, 'RankHub Site Audit']);
  return Number(r.insertId);
}

export function taskTextFor(rule, issues, { domain, crawlId, appUrl = '' } = {}) {
  const urls = [...new Set(issues.map((i) => i.url))];
  const lines = [
    `${rule.title} (${rule.severity}) on ${domain || 'the site'}, found by Site Audit crawl #${crawlId}.`,
    '',
    `Why it matters: ${rule.why}`,
    `How to fix: ${rule.fix}`,
    '',
    `Affected (${urls.length}${issues.length >= 25 ? '+' : ''}):`,
    ...issues.slice(0, 25).map((i) => `- ${i.url}${i.detail ? ` (${String(i.detail).slice(0, 100)})` : ''}`),
  ];
  return { title: `Fix: ${rule.title}`.slice(0, 160), description: lines.join('\n').slice(0, 4900) };
}

/**
 * createAuditTask(scope, { projectId, ruleId, url?, assigneeId?, dueDate? })
 * scope = { workspaceId, projectId, userId }. Returns { taskId, existing }.
 */
export async function createAuditTask(scope, { ruleId, url = null, assigneeId = null, dueDate = null } = {}) {
  const rule = ruleById(ruleId);
  if (!rule) { const e = new Error('Unknown audit rule'); e.status = 400; throw e; }
  const crawl = await one('SELECT id FROM crawls WHERE workspace_id = ? AND project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId]);
  if (!crawl) { const e = new Error('No finished crawl yet'); e.status = 404; throw e; }
  const issues = await q('SELECT url, detail FROM crawl_issues WHERE crawl_id = ? AND rule_id = ?' + (url ? ' AND url = ?' : '') + ' ORDER BY url LIMIT 25', url ? [crawl.id, rule.id, url] : [crawl.id, rule.id]);
  if (!issues.length) { const e = new Error('That issue is not in the latest crawl'); e.status = 404; throw e; }
  const key = sha(url || '');
  const prior = await one(`SELECT l.task_id FROM audit_issue_tasks l JOIN crm_tasks t ON t.id = l.task_id AND t.workspace_id = l.workspace_id AND t.project_id = l.project_id
    WHERE l.workspace_id = ? AND l.project_id = ? AND l.rule_id = ? AND l.url_hash = ? AND t.completed_at IS NULL ORDER BY l.id DESC LIMIT 1`, [scope.workspaceId, scope.projectId, rule.id, key]);
  if (prior) return { taskId: Number(prior.task_id), existing: true };
  const project = await one('SELECT domain FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]);
  const text = taskTextFor(rule, issues, { domain: project?.domain, crawlId: crawl.id });
  const contactId = await ensureAuditContact(scope);
  const due = dueDate || new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const task = await createTaskFull(scope, { contact_id: contactId, title: text.title, description: text.description, due_date: due, assignee_id: assigneeId || undefined, priority: rule.severity === 'error' ? 'high' : 'normal' });
  await q('INSERT INTO audit_issue_tasks (workspace_id, project_id, crawl_id, rule_id, url_hash, url, task_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [scope.workspaceId, scope.projectId, crawl.id, rule.id, key, url ? url.slice(0, 1024) : null, task.id, scope.userId ?? null]);
  return { taskId: Number(task.id), existing: false };
}

// rule id -> open task id, for the "Task #n" badge on the Issues view.
export async function openAuditTasks(workspaceId, projectId) {
  const rows = await q(`SELECT l.rule_id, l.url_hash, l.task_id FROM audit_issue_tasks l JOIN crm_tasks t ON t.id = l.task_id AND t.workspace_id = l.workspace_id AND t.project_id = l.project_id
    WHERE l.workspace_id = ? AND l.project_id = ? AND t.completed_at IS NULL`, [workspaceId, projectId]);
  const map = new Map();
  for (const r of rows) if (r.url_hash === sha('')) map.set(r.rule_id, Number(r.task_id));
  return map;
}
