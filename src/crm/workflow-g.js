// src/crm/workflow-g.js - GHL parity lane G (W4.5/W4.6 workflow canvas stats, settings and logs): the plain-language trigger line, trigger
// attempted/matched counts, contacts through each step, the list-page performance counts, and the team email when a step fails.
// No import from workflows.js (it imports this file); every function that reads or writes takes a scope { workspaceId, projectId } and
// filters by both. Flags in config.crm, all default off: CRM_WORKFLOW_STATS, CRM_WORKFLOW_ERROR_ALERTS, CRM_WORKFLOW_RETRY_RUN,
// CRM_WORKFLOW_COPY_STEPS. Nothing here sends to a customer: the alert goes to team members (users of the workspace) only.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { notify } from './notifications.js';
import { txRetry } from './store.js';

export const gOn = (key) => config.crm?.[key] === true;
export const STATS_DAYS = 30;

// ---------- the trigger in plain words (GHL-402) ----------
const words = (k) => String(k).replace(/_/g, ' ');
const list = (v) => String(v).split('|').map((x) => x.trim()).filter(Boolean);
export function filterPhrase(k, v) {
  const val = String(v ?? '').trim();
  if (!val) return '';
  if (k === 'days') return `at least ${val} day${val === '1' ? '' : 's'}`;
  if (k === 'hours') return `at least ${val} hour${val === '1' ? '' : 's'}`;
  if (k === 'within_days') return `within ${val} day${val === '1' ? '' : 's'}`;
  if (k === 'keyword') return `the text mentions ${list(val).join(' or ')}`;
  if (k === 'score_min') return `the engagement score reaches ${val}`;
  if (k === 'score_max') return `the engagement score drops to ${val}`;
  if (k.endsWith('_min')) return `${words(k.slice(0, -4))} is at least ${val}`;
  if (k.endsWith('_max')) return `${words(k.slice(0, -4))} is at most ${val}`;
  if (k.endsWith('_contains')) return `${words(k.slice(0, -9))} contains ${list(val).join(' or ')}`;
  const alts = list(val);
  return alts.length > 1 ? `${words(k)} is ${alts.join(' or ')}` : `${words(k)} is ${val}`;
}
// "Starts when <trigger>, and only when <filter>, <filter>." A workflow with no trigger says so.
export function narrateTrigger(label, filters = {}) {
  if (!label) return 'No trigger chosen yet: nothing starts this workflow.';
  const parts = Object.entries(filters || {}).map(([k, v]) => filterPhrase(k, v)).filter(Boolean);
  const head = `Starts when: ${label}`;
  return parts.length ? `${head}, and only when ${parts.join(', and ')}.` : `${head}. Every time it happens.`;
}

// ---------- trigger attempted / matched (GHL-402, D-A3-014) ----------
// Called by dispatch for each published workflow that listens for the event, matched = it passed the trigger filters.
// Counts are collected in memory during the dispatch batch and written after it commits (flushTallies), so the shared
// per-workflow-per-day counter row is never locked inside the enrollment transaction.
export function tallyTrigger(tallies, scope, workflowId, matched) {
  if (!gOn('workflowStats') || !tallies) return;
  const t = tallies.get(workflowId) || { scope, attempted: 0, matched: 0 };
  t.attempted += 1; if (matched) t.matched += 1;
  tallies.set(workflowId, t);
}
export async function flushTallies(tallies) {
  if (!gOn('workflowStats') || !tallies || !tallies.size) return;
  const rows = [...tallies.entries()].sort((x, y) => Number(x[0]) - Number(y[0]));
  await txRetry(async (db) => {
    for (const [workflowId, t] of rows) {
      await db.run(`INSERT INTO crm_workflow_trigger_stats (workspace_id, project_id, workflow_id, day, attempted, matched) VALUES (?,?,?,UTC_DATE(),?,?)
        ON DUPLICATE KEY UPDATE attempted=attempted+VALUES(attempted), matched=matched+VALUES(matched)`, [t.scope.workspaceId, t.scope.projectId, workflowId, t.attempted, t.matched]);
    }
  });
}
export async function triggerStats(scope, workflowId, days = STATS_DAYS) {
  const r = await one(`SELECT COALESCE(SUM(attempted),0) AS attempted, COALESCE(SUM(matched),0) AS matched FROM crm_workflow_trigger_stats
    WHERE workspace_id=? AND project_id=? AND workflow_id=? AND day>=DATE_SUB(UTC_DATE(), INTERVAL ? DAY)`, [scope.workspaceId, scope.projectId, workflowId, Number(days)]);
  const attempted = Number(r?.attempted || 0); const matched = Number(r?.matched || 0);
  return { days, attempted, matched, unmatched: Math.max(0, attempted - matched) };
}

// ---------- contacts through each step (D-A3-014) ----------
// reached = distinct enrollments whose log has this step in the last N days; failed = those where it failed; waiting = enrollments sitting on it now.
export async function stepStats(scope, workflowId, days = STATS_DAYS) {
  const since = new Date(Date.now() - days * 86400000);
  const rows = await q(`SELECT l.step_id, COUNT(DISTINCT l.run_id) AS reached, COUNT(DISTINCT CASE WHEN l.outcome='failed' THEN l.run_id END) AS failed
    FROM crm_workflow_step_log l JOIN crm_workflow_runs r ON r.id=l.run_id AND r.workspace_id=l.workspace_id AND r.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND r.workflow_id=? AND l.created_at>=? GROUP BY l.step_id LIMIT 300`, [scope.workspaceId, scope.projectId, workflowId, since]);
  const waits = await q(`SELECT current_step, COUNT(*) AS n FROM crm_workflow_runs WHERE workspace_id=? AND project_id=? AND workflow_id=? AND status IN ('active','waiting')
    GROUP BY current_step LIMIT 300`, [scope.workspaceId, scope.projectId, workflowId]);
  const out = {};
  for (const r of rows) out[r.step_id] = { reached: Number(r.reached), failed: Number(r.failed), waiting: 0 };
  for (const w of waits) if (w.current_step) (out[w.current_step] ||= { reached: 0, failed: 0, waiting: 0 }).waiting = Number(w.n);
  return out;
}
// What the builder draws: the trigger numbers and the per-step numbers, plus how many enrollments started in the window.
export async function canvasStats(scope, workflowId) {
  const started = await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workspace_id=? AND project_id=? AND workflow_id=? AND created_at>=DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)', [scope.workspaceId, scope.projectId, workflowId, STATS_DAYS]);
  return { days: STATS_DAYS, started: Number(started?.n || 0), trigger: await triggerStats(scope, workflowId), steps: await stepStats(scope, workflowId) };
}

// ---------- the list page (GHL-401) ----------
// Per workflow, last 30 days: enrollments started, finished, failed, and how many message steps ran. Opened, clicked and replied are
// not tracked per workflow here (they live on the message), so they are not shown and never guessed.
const MESSAGE_STEP = /sms|email|whatsapp|message|review_request|voicemail/;
// A step that sends to a customer or moves money: replaying over one of these repeats it (retry-run asks for explicit consent).
export const REPEAT_RISK_STEP = /sms|email|whatsapp|message|review_request|voicemail|charge|invoice|payment|send_/;
export async function listPerformance(scope, workflowIds) {
  const ids = [...new Set((workflowIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 500);
  const out = {};
  if (!ids.length) return out;
  const ph = ids.map(() => '?').join(',');
  const since = new Date(Date.now() - STATS_DAYS * 86400000);
  const runs = await q(`SELECT workflow_id, COUNT(*) AS started, SUM(status='done') AS done, SUM(status='failed') AS failed FROM crm_workflow_runs
    WHERE workspace_id=? AND project_id=? AND created_at>=? AND workflow_id IN (${ph}) GROUP BY workflow_id`, [scope.workspaceId, scope.projectId, since, ...ids]);
  for (const r of runs) out[r.workflow_id] = { started: Number(r.started), done: Number(r.done || 0), failed: Number(r.failed || 0), messages: 0 };
  const steps = await q(`SELECT r.workflow_id, l.step_type, COUNT(*) AS n FROM crm_workflow_step_log l JOIN crm_workflow_runs r ON r.id=l.run_id AND r.workspace_id=l.workspace_id AND r.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.outcome='ok' AND l.created_at>=? AND r.workflow_id IN (${ph}) GROUP BY r.workflow_id, l.step_type`, [scope.workspaceId, scope.projectId, since, ...ids]);
  for (const s of steps) if (MESSAGE_STEP.test(s.step_type)) (out[s.workflow_id] ||= { started: 0, done: 0, failed: 0, messages: 0 }).messages += Number(s.n);
  return out;
}

// ---------- email when a step fails (D-A3-013, GHL-403) ----------
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
export const ERROR_EMAIL_MAX = 10;
export const ERROR_EMAIL_WINDOW_MIN = 15; // at most one failure email per workflow per window
export const ERROR_EMAIL_DAILY_MAX = 20; // and at most this many per workflow per UTC day
// "a@x.com, b@y.com" (commas, semicolons, spaces or new lines) to a clean lower-case list; a bad address is an error the caller shows.
export function cleanEmails(value) {
  const raw = String(value ?? '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const out = [...new Set(raw)];
  const bad = out.find((e) => !EMAIL.test(e) || e.length > 120);
  if (bad) return { error: `${bad.slice(0, 60)} is not an email address` };
  if (out.length > ERROR_EMAIL_MAX) return { error: `Use up to ${ERROR_EMAIL_MAX} addresses` };
  return { emails: out };
}
// Called inside advance()'s transaction when a step fails. Only active team members of this workspace whose email is on the list are told
// (an address that is not a user here is skipped, so this can never mail a customer). One notification (and email) per failed run.
export async function alertFailure(db, scope, run, step, detail) {
  if (!gOn('workflowErrorAlerts')) return { notified: 0 };
  const st = await db.get('SELECT error_emails FROM crm_workflow_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const { emails } = cleanEmails(st?.error_emails || '');
  if (!emails?.length) return { notified: 0 };
  const users = await db.all(`SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND LOWER(email) IN (${emails.map(() => '?').join(',')}) LIMIT 50`, [scope.workspaceId, ...emails]);
  if (!users.length) return { notified: 0 };
  const w = await db.get('SELECT name FROM crm_workflows WHERE id=? AND workspace_id=? AND project_id=?', [run.workflow_id, scope.workspaceId, scope.projectId]);
  // Throttle (review fix): every failed run still gets its in-app row, but the email goes at most once per workflow per window and
  // ERROR_EMAIL_DAILY_MAX a day; failures held back are counted in the next email. The row is locked so a burst cannot all pass.
  await db.run('INSERT IGNORE INTO crm_workflow_alert_state (workspace_id, project_id, workflow_id) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, Number(run.workflow_id)]);
  const stt = await db.get(`SELECT held, sent_today, TIMESTAMPDIFF(SECOND, last_sent_at, UTC_TIMESTAMP(3)) AS age, (sent_day=UTC_DATE()) AS same_day FROM crm_workflow_alert_state
    WHERE workspace_id=? AND project_id=? AND workflow_id=? FOR UPDATE`, [scope.workspaceId, scope.projectId, Number(run.workflow_id)]);
  const sentToday = stt?.same_day ? Number(stt.sent_today) : 0;
  const emailNow = (stt?.age == null || Number(stt.age) >= ERROR_EMAIL_WINDOW_MIN * 60) && sentToday < ERROR_EMAIL_DAILY_MAX;
  const held = Number(stt?.held || 0);
  if (emailNow) await db.run('UPDATE crm_workflow_alert_state SET last_sent_at=UTC_TIMESTAMP(3), held=0, sent_day=UTC_DATE(), sent_today=? WHERE workspace_id=? AND project_id=? AND workflow_id=?', [sentToday + 1, scope.workspaceId, scope.projectId, Number(run.workflow_id)]);
  else await db.run('UPDATE crm_workflow_alert_state SET held=held+1 WHERE workspace_id=? AND project_id=? AND workflow_id=?', [scope.workspaceId, scope.projectId, Number(run.workflow_id)]);
  const title = `Workflow step failed: ${w?.name || 'workflow'}`;
  const more = emailNow && held ? ` ${held} more failure${held === 1 ? '' : 's'} since the last email were not emailed; see Enrollment History.` : '';
  const body = `Step ${step?.name || step?.type || step?.id || ''} (${step?.id || ''}) failed: ${String(detail || '').replace(/\s+/g, ' ').slice(0, 300)}. Enrollment ${run.id}. Open Enrollment History to retry it.${more}`;
  const url = `/crm/workflows?project=${scope.projectId}&w=${Number(run.workflow_id)}&tab=history`;
  return notify(scope, users.map((u) => u.id), { kind: 'workflow_notification', title, body, url }, { db, forceEmail: emailNow });
}

// The steps (id and name) of the version each given failed run runs, keyed by run id, so Replay-from lists what the retry will check
// (the run's own version, not the draft).
export async function runVersionSteps(scope, workflowId, runIds) {
  const ids = [...new Set((runIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  const out = {};
  if (!ids.length) return out;
  const rows = await q(`SELECT r.id AS run_id, v.definition FROM crm_workflow_runs r JOIN crm_workflow_versions v ON v.id=r.version_id AND v.workspace_id=r.workspace_id AND v.project_id=r.project_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.workflow_id=? AND r.id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, Number(workflowId), ...ids]);
  for (const r of rows) {
    let d = {}; try { d = typeof r.definition === 'string' ? JSON.parse(r.definition || '{}') : r.definition || {}; } catch { d = {}; }
    out[r.run_id] = (d.steps || []).map((s) => ({ id: String(s.id), name: String(s.name || s.type || s.id) }));
  }
  return out;
}
