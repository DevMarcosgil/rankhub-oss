// src/field/home-widgets.js — lane E (Roofr walk 2026-10-30, rows RX-w1-01..06): the Jobs home page's follow-up cards,
// New menu, this-week card, task buckets with search, "view as" person switch and the cross-job activity feed.
// The pure rules come first (tested without a database); the loaders at the bottom read our own tables and respect
// the same job-access filter as the rest of the home page.
import { q } from '../db.js';
import * as team from './team.js';
import { businessDay, fromBusinessTime } from './store.js';

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const money = c => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

// ---------- follow-up cards (RX-w1-01) ----------
// counts: { leads, sent: {count, cents}, viewed: {count, cents}, overdue: {count, cents} }. Dollar amounts only with money.view.
export function followUpCards(counts = {}, { projectId, moneyView = false, leadsHidden = false } = {}) {
  const p = `project=${projectId}`;
  const cards = [];
  if (!leadsHidden) cards.push({ key: 'leads', label: 'Leads with no job yet', count: Number(counts.leads || 0), cents: null, href: `/crm/contacts?${p}` });
  const row = (key, label, c, href) => ({ key, label, count: Number(c?.count || 0), cents: moneyView ? Number(c?.cents || 0) : null, href });
  cards.push(row('sent', 'Proposals sent, not opened', counts.sent, `/field/proposals?${p}&status=sent`));
  cards.push(row('viewed', 'Proposals opened, not signed', counts.viewed, `/field/proposals?${p}&status=viewed`));
  if (moneyView) cards.push(row('overdue', 'Overdue invoices', counts.overdue, `/field/receivables?${p}&state=open`));
  return cards.map(c => ({ ...c, amount: c.cents == null ? '' : money(c.cents), tone: c.count > 0 ? 'attention' : 'calm' }));
}

// ---------- New menu (RX-w1-03) ----------
export function homeNewMenu(projectId, perms = {}) {
  const p = `project=${projectId}`; const out = [];
  if (perms.jobs_edit !== false) {
    out.push({ key: 'job', label: 'Job', href: `/field/board?${p}&new=1#new-job` });
    out.push({ key: 'report', label: 'Measurement', href: `/field/measure?${p}` });
    out.push({ key: 'proposal', label: 'Proposal', href: `/field/proposals?${p}` });
  }
  out.push({ key: 'contact', label: 'Contact', href: `/crm/contacts?${p}&new=1` });
  out.push({ key: 'task', label: 'Task', href: `/crm/tasks?${p}&new=1` });
  return out;
}

// ---------- this week (RX-w1-04) ----------
// Sunday-first week around `today`: [{ date, dow, today, count, events: first three }]
export function weekCard(events = [], today, { max = 3 } = {}) {
  const start = addDays(today, -new Date(`${today}T12:00:00Z`).getUTCDay());
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDays(start, i);
    const mine = events.filter(e => String(e.date || '').slice(0, 10) === date);
    return { date, dow: names[i], today: date === today, count: mine.length, events: mine.slice(0, max), more: Math.max(0, mine.length - max) };
  });
}

// ---------- tasks: due now and upcoming, with search (RX-w1-05) ----------
// Calendar dates stay local. DATETIME values arrive as UTC instants from MySQL.
function dayOf(t) {
  if (t.due_day) return String(t.due_day).slice(0, 10);
  if (!t.due_at) return '';
  if (typeof t.due_at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.due_at)) return t.due_at;
  const date = new Date(t.due_at);
  return Number.isFinite(date.getTime()) ? businessDay(date).date : '';
}
export function taskBuckets(tasks = [], today, { q: needle = '' } = {}) {
  const n = String(needle || '').trim().toLowerCase();
  const hit = t => !n || String(t.title || '').toLowerCase().includes(n) || String(t.job_code || '').toLowerCase().includes(n) || String(t.contact_name || '').toLowerCase().includes(n);
  const live = tasks.filter(t => !t.completed_at && hit(t)).map(t => ({ ...t, due_day: dayOf(t) })).filter(t => t.due_day);
  live.sort((a, b) => a.due_day.localeCompare(b.due_day));
  return {
    due: live.filter(t => t.due_day <= today).map(t => ({ ...t, overdue: t.due_day < today })),
    upcoming: live.filter(t => t.due_day > today),
  };
}

// ---------- view as another person (RX-w1-02) ----------
// Only a manager (can switch) may look at someone else's home; anyone else always sees their own.
export function asUserOf(raw, members = [], { me, canSwitch = false } = {}) {
  const id = String(raw ?? '').trim();
  if (!canSwitch || !/^\d+$/.test(id) || String(me) === id) return { id: me == null ? null : Number(me), name: '', switched: false };
  const m = members.find(u => String(u.id) === id);
  return m ? { id: Number(m.id), name: m.name || m.email || `User ${m.id}`, switched: true } : { id: me == null ? null : Number(me), name: '', switched: false };
}

// ---------- recent job updates feed with quick filters (RX-w1-06) ----------
export const FEED_GROUPS = Object.freeze({ stage: 'Stage changes', notes: 'Notes', proposals: 'Proposals', orders: 'Material orders', messages: 'Emails and texts', events: 'Events', photos: 'Photos' });
export function feedGroupOf(kind) {
  const k = String(kind || '').toLowerCase();
  if (k === 'status' || k === 'move') return 'stage';
  if (k === 'note') return 'notes';
  if (/proposal|change_order/.test(k)) return 'proposals';
  if (/order|work_order/.test(k)) return 'orders';
  if (/^(email|sms|message|call)/.test(k)) return 'messages';
  if (/schedule|appointment|event/.test(k)) return 'events';
  if (/^photo/.test(k)) return 'photos';
  return 'other';
}
export const feedGroupsOf = v => [].concat(v || []).flatMap(x => String(x).split(',')).map(s => s.trim()).filter(g => Object.hasOwn(FEED_GROUPS, g));
export function filterFeed(entries = [], groups = []) {
  const set = new Set(feedGroupsOf(groups));
  return set.size ? entries.filter(e => set.has(feedGroupOf(e.kind))) : entries;
}

// ---------- loaders (database) ----------
// Counts and dollar totals for the proposal cards, plus overdue invoices when the caller already loaded them.
export async function proposalFollowUps(scope) {
  const only = await team.jobFilterSql(scope, 'fp.job_id');
  const rows = await q(`SELECT fp.status, COUNT(*) AS n, COALESCE(SUM(d.total_cents),0) AS cents FROM field_proposals fp JOIN crm_documents d ON d.id=fp.document_id
    WHERE fp.workspace_id=? AND fp.project_id=? AND fp.status IN ('sent','viewed','partially_signed')${only.sql} GROUP BY fp.status`, [scope.workspaceId, scope.projectId, ...only.args]);
  const out = { sent: { count: 0, cents: 0 }, viewed: { count: 0, cents: 0 } };
  for (const r of rows) { const k = r.status === 'sent' ? 'sent' : 'viewed'; out[k].count += Number(r.n); out[k].cents += Number(r.cents); }
  return out;
}
// Add a calendar date before converting midnight to UTC. The local day may span 23 or 25 hours.
export const taskBoundary = today => fromBusinessTime(addDays(today, 1), '00:00');

async function openTasks(scope, upcoming, { today, boundary = taskBoundary(today), userId = null, assigned = null, limit = 40 }) {
  const only = await team.jobFilterSql(scope, 't.job_id', { nullable: true });
  const args = [scope.workspaceId, scope.projectId, boundary, ...only.args];
  let filter = only.sql;
  // A tech can pick up unclaimed tasks on their own jobs. A jobless reminder must be assigned to them.
  const mine = assigned ?? await team.visibleJobIds(scope);
  if (mine) {
    const ids = [...mine];
    const job = ids.length ? `t.job_id IN (${ids.map(() => '?').join(',')}) AND (t.assignee_id IS NULL OR t.assignee_id=?)` : '0=1';
    filter += ` AND ((${job}) OR (t.job_id IS NULL AND t.assignee_id=?))`;
    if (ids.length) args.push(...ids, scope.userId);
    args.push(scope.userId);
  }
  if (userId) { filter += ' AND t.assignee_id=?'; args.push(userId); }
  if (!upcoming) args.push(scope.userId ?? 0);
  args.push(limit);
  return q(`SELECT t.id, t.title, t.due_at, t.completed_at, t.contact_id, t.job_id, t.assignee_id, c.name AS contact_name, j.job_code FROM crm_tasks t
    LEFT JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id AND c.project_id=t.project_id
    LEFT JOIN field_jobs j ON j.id=t.job_id AND j.workspace_id=t.workspace_id AND j.project_id=t.project_id
    WHERE t.workspace_id=? AND t.project_id=? AND t.completed_at IS NULL AND t.due_at ${upcoming ? '>=' : '<'} ?${filter}
      AND (t.contact_id IS NULL OR c.id IS NOT NULL) AND (t.job_id IS NULL OR (j.id IS NOT NULL AND j.deleted_at IS NULL))
    ORDER BY ${upcoming ? '' : '(t.assignee_id=?) DESC,'} t.due_at, t.id LIMIT ?`, args);
}
export const dueTasks = (scope, options) => openTasks(scope, false, options);
export const upcomingTasks = (scope, options) => openTasks(scope, true, options);

export async function recentJobUpdates(scope, { limit = 60 } = {}) {
  const only = await team.jobFilterSql(scope, 'l.job_id');
  return q(`SELECT l.id, l.job_id, l.kind, l.said, l.created_at, j.job_code, j.address FROM field_log l JOIN field_jobs j ON j.id=l.job_id
    WHERE l.workspace_id=? AND l.project_id=? AND j.deleted_at IS NULL${only.sql} ORDER BY l.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, ...only.args, limit]);
}
export const teamMembers = s => q('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY id LIMIT 200', [s.workspaceId]);
