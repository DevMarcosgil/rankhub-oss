// src/simple/crm-today.js: the CRM "Today" home (spec 2026-10-04-one-journey §5) and the Field board's CRM strip.
import { q, one } from '../db.js';
import { dealVisibilitySql } from '../crm/store.js';
import { config } from '../config.js';
import { businessDay, fromBusinessTime } from '../field/store.js';
import { jobFilterSql } from '../field/job-access.js';
import { notTrashed } from '../field/schema-probe.js';
import { listLeadSources } from '../crm/contacts-extra.js';
import { getProfile } from './profiles.js';
import { SERVICES } from './keywords.js';
import { verticalFor } from '../routes/simple.js';

const OPEN = "o.archived_at IS NULL AND (o.status IS NULL OR o.status='open')";
// Open deals waiting at the start of the journey (new_lead, contacted) and bids out (bid_sent), in every pipeline whose
// stages carry those steps (the Customer journey and a mapped older default). Assigned-only logins see only theirs.
export async function waitingCounts(scope) {
  const vis = await dealVisibilitySql(scope, 'o');
  const row = await one(`SELECT SUM(s.journey_step IN ('new_lead','contacted')) AS leads, SUM(s.journey_step = 'bid_sent') AS bids
    FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    JOIN crm_contacts c ON c.id=o.contact_id AND c.deleted_at IS NULL
    WHERE o.workspace_id=? AND o.project_id=? AND ${OPEN} AND s.journey_step IN ('new_lead','contacted','bid_sent')${vis.sql}`, [scope.workspaceId, scope.projectId, ...vis.args]);
  return { leads: Number(row?.leads || 0), bids: Number(row?.bids || 0) };
}

export const LIST_LIMIT = 10; export const SHOW_ALL_LIMIT = 100; export const BID_STALE_DAYS = 3; export const REVIEW_WINDOW_DAYS = 14;
export const sendingOn = () => !!config.crm?.sendEnabled; // plan ruling 10: the deploy flag only
const days = (t) => Math.max(0, Math.floor((Date.now() - new Date(t).getTime()) / 86400000));
const nextDay = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10); };
const mapsUrl = (a) => (a ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(a)}` : null);
const addressOf = (c) => [c.address_line1, c.city, c.state].filter(Boolean).join(', ');

async function dealList(scope, where, extraArgs, order, limit) {
  const vis = await dealVisibilitySql(scope, 'o');
  const base = `FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id AND c.deleted_at IS NULL
    WHERE o.workspace_id=? AND o.project_id=? AND ${OPEN} AND ${where}${vis.sql}`;
  const args = [scope.workspaceId, scope.projectId, ...extraArgs, ...vis.args];
  const count = Number((await one(`SELECT COUNT(*) AS n ${base}`, args)).n);
  const rows = await q(`SELECT o.id, o.title, o.amount_cents, o.stage_id, o.contact_id, COALESCE(o.stage_changed_at, o.created_at) AS since, s.journey_step, c.name, c.phone ${base} ORDER BY ${order} LIMIT ?`, [...args, limit]);
  return { count, rows: rows.map(r => ({ ...r, days: days(r.since), tel: r.phone ? String(r.phone).replace(/[^\d+]/g, '') : null })) };
}

export async function loadToday(scope, { show = '' } = {}) {
  await (await import('../field/boards.js')).ensureWorkflows(scope); // field_statuses must exist for the Paid lookup below
  const lim = (k) => (show === k ? SHOW_ALL_LIMIT : LIST_LIMIT);
  const team = await import('../field/team.js');
  const hideMoney = !(await team.can(scope, 'money.view'));
  const leads = await dealList(scope, "s.journey_step IN ('new_lead','contacted')", [], 'since ASC, o.id ASC', lim('leads'));
  const bids = await dealList(scope, "s.journey_step = 'bid_sent' AND COALESCE(o.stage_changed_at, o.created_at) < CURRENT_TIMESTAMP(3) - INTERVAL ? DAY", [BID_STALE_DAYS], 'since ASC, o.id ASC', lim('bids'));
  // Visits today: appointments in today's Eastern business day + jobs whose build starts today.
  const today = businessDay().date;
  const from = fromBusinessTime(today, '00:00').getTime(); const to = fromBusinessTime(nextDay(today), '00:00').getTime();
  const appts = await q(`SELECT a.id, a.title, a.start_ms, c.name, c.phone, c.address_line1, c.city, c.state FROM crm_appointments a
    JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id AND c.deleted_at IS NULL
    WHERE a.workspace_id=? AND a.project_id=? AND a.status<>'cancelled' AND a.start_ms>=? AND a.start_ms<? ORDER BY a.start_ms`, [scope.workspaceId, scope.projectId, from, to]);
  const jf = await jobFilterSql(scope, 'j.id');
  const builds = await q(`SELECT j.id, j.job_code, j.address, c.name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.date_build_start=? AND j.archived_at IS NULL${await notTrashed('j')}${jf.sql} ORDER BY j.id`, [scope.workspaceId, scope.projectId, today, ...jf.args]);
  const visitRows = [
    ...appts.map(a => ({ kind: 'appointment', id: a.id, title: a.title || 'Appointment', name: a.name, when: new Date(Number(a.start_ms)), tel: a.phone ? String(a.phone).replace(/[^\d+]/g, '') : null, maps: mapsUrl(addressOf(a)), address: addressOf(a) })),
    ...builds.map(j => ({ kind: 'job', id: j.id, title: `Build starts: ${j.job_code}`, name: j.name, job_code: j.job_code, maps: mapsUrl(j.address), address: j.address })),
  ];
  // Reviews to ask: Paid in the last 14 days (status_changed_at), no review request for the contact.
  // EXISTS, not JOIN + GROUP BY: one row per job without relying on ONLY_FULL_GROUP_BY functional-dependency rules,
  // which MySQL 8 and MariaDB apply differently.
  const reviewRows = await q(`SELECT j.id, j.job_code, j.contact_id, j.status_changed_at, c.name FROM field_jobs j
    JOIN crm_contacts c ON c.id=j.contact_id AND c.deleted_at IS NULL
    WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${await notTrashed('j')}${jf.sql}
      AND EXISTS (SELECT 1 FROM field_statuses fs WHERE fs.project_id=j.project_id AND fs.label=j.status AND fs.journey_step='paid' AND fs.archived_at IS NULL AND (fs.workflow_id=j.workflow_id OR j.workflow_id IS NULL))
      AND j.status_changed_at >= CURRENT_TIMESTAMP(3) - INTERVAL ? DAY
      AND NOT EXISTS (SELECT 1 FROM crm_review_requests r WHERE r.project_id=j.project_id AND r.contact_id=j.contact_id AND r.kind='review' AND r.status<>'cancelled')
    ORDER BY j.status_changed_at DESC`, [scope.workspaceId, scope.projectId, ...jf.args, REVIEW_WINDOW_DAYS]);
  const settings = await one('SELECT review_url FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const project = await one('SELECT id, domain FROM projects WHERE id=?', [scope.projectId]);
  const profile = await getProfile(scope.projectId).catch(() => null);
  const services = profile?.services?.length ? profile.services : SERVICES[verticalFor(project)] || [];
  const sources = (await listLeadSources(scope)).map(r => r.name);
  return {
    hideMoney, sendingOn: sendingOn(), reviewUrl: settings?.review_url || '', services, sources,
    leads: { ...leads, all: show === 'leads' }, bids: { ...bids, all: show === 'bids' },
    visits: { count: visitRows.length, rows: visitRows.slice(0, lim('visits')), all: show === 'visits' },
    reviews: { count: reviewRows.length, rows: reviewRows.slice(0, lim('reviews')), all: show === 'reviews' },
  };
}
