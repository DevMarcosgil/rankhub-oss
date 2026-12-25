// src/tools/field-home.js — BQ-32 (r11 track A, 2026-10-05): the Jobs home page (/field/home). One page for the start
// of the day: today's tasks (open, due today or overdue), today's calendar events, the newest photos, new leads (last
// 7 days) and unpaid invoices. Read-only. Every list respects job access: an assigned-only (Crew) login sees only its
// own jobs' tasks, events, photos and invoices, and no leads (a lead is not on a job yet). Unpaid invoices need
// money.view; without it the section is replaced by a note and no amount reaches the view model.
import { registerTool } from './registry.js';
import { translator } from '../i18n.js'; // i18n-es-complete: vm KPI labels render raw in templates
import { one, q } from '../db.js';
import * as team from '../field/team.js';
import * as cal from '../field/calendar.js';
import * as field from '../field/store.js';
import * as hw from '../field/home-widgets.js'; // lane E (RX-w1-01..06): follow-up cards, New menu, week card, task buckets, view-as, activity feed

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Jobs belong to a project (one per brand or business).' };
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const LIMIT = 12;
const HOME_VIEW_KEY = 'home_view';
const CLOSED_STATUSES = new Set(['completed', 'invoiced', 'paid', 'canceled', 'cancelled']);
const HOME_VIEWS = Object.freeze([
  { key: 'manager', label: 'Manager', description: 'Team health, job progress, new leads and money you are allowed to see.' },
  { key: 'production', label: 'Production Manager', description: 'Schedule, dispatch, open work, checklists and job photos.' },
  { key: 'tech', label: 'Field Tech', description: 'Your assigned jobs, today’s plan, job notes, photos and time.' },
]);
const HOME_VIEW_KEYS = new Set(HOME_VIEWS.map((v) => v.key));

async function homeViewPreference(scope) {
  const row = await one('SELECT value FROM field_user_prefs WHERE workspace_id=? AND project_id=? AND user_id=? AND pref_key=?',
    [scope.workspaceId, scope.projectId, scope.userId, HOME_VIEW_KEY]);
  return HOME_VIEW_KEYS.has(String(row?.value || '')) ? String(row.value) : '';
}

async function defaultHomeView(scope, perms) {
  if (await team.visibleJobIds(scope)) return 'tech';
  if (perms.money_view) return 'manager';
  if (perms.jobs_edit) return 'production';
  return 'tech';
}

async function saveHomeView(scope, view) {
  if (!HOME_VIEW_KEYS.has(view)) {
    const err = new Error('Choose Manager, Production Manager or Field Tech.');
    err.crm = true; err.statusCode = 400; throw err;
  }
  await q(`INSERT INTO field_user_prefs (workspace_id, project_id, user_id, pref_key, value)
    VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value=VALUES(value), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, scope.userId, HOME_VIEW_KEY, view]);
}

export async function homeData(scope, { moneyView = false, view = 'manager', onlyAssignee = null, taskQuery = '' } = {}) {
  const ws = scope.workspaceId; const pid = scope.projectId;
  const today = field.businessDay().date;
  const vis = await team.visibleJobIds(scope);
  const assigned = view === 'tech' ? await team.myJobIds(scope) : null;
  const taskOptions = { boundary: hw.taskBoundary(today), userId: onlyAssignee, assigned };
  const [tasks, upcoming] = await Promise.all([
    hw.dueTasks(scope, { ...taskOptions, limit: LIMIT }),
    hw.upcomingTasks(scope, taskOptions).catch(() => []),
  ]);
  for (const t of [...tasks, ...upcoming]) {
    t.due_day = field.businessDay(new Date(t.due_at)).date;
    if (!moneyView) t.title = team.maskMoneyText(t.title); // #83: mask before search, JSON and rendering
  }
  for (const t of tasks) t.overdue = t.due_day < today;
  const buckets = hw.taskBuckets([...tasks, ...upcoming], today, { q: taskQuery });
  const weekFrom = hw.weekCard([], today)[0].date;
  const [{ events }, weekly] = await Promise.all([
    cal.loadEvents(scope, { from: today, to: addDays(today, 1), includeMyReminders: true }),
    cal.loadEvents(scope, { from: weekFrom, to: addDays(weekFrom, 7), includeMyReminders: true })
      .then(r => r.events).catch(() => []),
  ]);
  const allowed = e => {
    const mine = Number(e.user_id) === Number(scope.userId);
    if (onlyAssignee && Number(e.user_id) !== Number(onlyAssignee)) return false;
    if (e.job_id != null && vis && !vis.has(Number(e.job_id))) return false;
    if (e.kind === 'task' && (assigned || vis)) {
      return e.job_id == null ? mine : (assigned || vis).has(Number(e.job_id)) && (e.user_id == null || mine);
    }
    return !assigned || (e.job_id == null ? mine : assigned.has(Number(e.job_id)));
  };
  const visible = rows => rows.filter(allowed).map(e => moneyView ? e :
    { ...e, title: team.maskMoneyText(e.title), sub: team.maskMoneyText(e.sub) });
  const todays = visible(events).filter(e => e.date === today).slice(0, 30);
  const week = hw.weekCard(visible(weekly), today);
  const openJobs = (await field.listJobs(scope)).filter((j) => {
    if (assigned && !assigned.has(Number(j.id))) return false;
    return !CLOSED_STATUSES.has(String(j.status || '').trim().toLowerCase());
  });
  const jobs = openJobs.slice(0, LIMIT).map((j) => ({
    id: Number(j.id), job_code: j.job_code, status: j.status || '', type: j.type || '', address: j.address || '',
    customer_name: j.customer_name || '', customer_phone: j.customer_phone || '',
    description: moneyView ? (j.description || '') : team.maskMoneyText(j.description || ''),
    date_contract: j.date_contract || null, date_permit_app: j.date_permit_app || null,
    date_material_del: j.date_material_del || null, date_build_start: j.date_build_start || null,
    date_build_end: j.date_build_end || null,
  }));
  const ph = await team.photoFilterSql(scope, 'p');
  const photoIds = assigned ? [...assigned] : [];
  const photoView = assigned ? (photoIds.length
    ? { sql: ` AND p.job_id IN (${photoIds.map(() => '?').join(',')})`, args: photoIds }
    : { sql: ' AND 0=1', args: [] }) : { sql: '', args: [] };
  const photos = await q(`SELECT p.id, p.job_id, p.stage, p.caption, p.created_at, j.job_code FROM field_photos p LEFT JOIN field_jobs j ON j.id=p.job_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL AND (j.id IS NULL OR j.deleted_at IS NULL)${ph.sql}${photoView.sql} ORDER BY p.id DESC LIMIT ?`, [ws, pid, ...ph.args, ...photoView.args, LIMIT]);
  if (!moneyView) for (const p of photos) if (p.caption != null) p.caption = team.maskMoneyText(p.caption);
  const leads = vis || view !== 'manager' ? [] : await q(`SELECT id, name, source, phone, email, created_at FROM crm_contacts
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND merged_into_id IS NULL AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
      AND NOT EXISTS (SELECT 1 FROM field_jobs fj WHERE fj.contact_id=crm_contacts.id) ORDER BY id DESC LIMIT ?`, [ws, pid, LIMIT]);
  let invoices = null;
  if (moneyView && view === 'manager') {
    const onlyDocs = await team.jobFilterSql(scope, 'd.field_job_id');
    invoices = await q(`SELECT d.id, d.number, d.status, d.due_date, d.total_cents, d.paid_cents, d.credited_cents, d.field_job_id AS job_id, j.job_code, c.name AS contact_name FROM crm_documents d
      LEFT JOIN crm_contacts c ON c.id=d.contact_id LEFT JOIN field_jobs j ON j.id=d.field_job_id
      WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status NOT IN ('draft','void','paid')
        AND d.total_cents - d.paid_cents - COALESCE(d.credited_cents, 0) > 0${onlyDocs.sql}
      ORDER BY d.due_date IS NULL, d.due_date, d.id LIMIT ?`, [ws, pid, ...onlyDocs.args, LIMIT]);
    for (const i of invoices) { i.balance_cents = Number(i.total_cents) - Number(i.paid_cents) - Number(i.credited_cents || 0); i.overdue = !!i.due_date && String(new Date(i.due_date).toISOString()).slice(0, 10) < today; }
    // Live check 10/12: an open job A/R line (field_ar, e.g. one imported from Roofing Books) is unpaid money too; the
    // A/R page counted it and Home said "Unpaid invoices 0". Same open items as /field/receivables, same job visibility.
    const { listOpenItems } = await import('../books/open-items.js');
    const ar = (await listOpenItems(scope, 'ar', { state: 'open' }, today)).rows.filter(r => r.kind === 'ar' && r.balance_cents > 0);
    invoices.push(...ar.slice(0, Math.max(0, LIMIT - invoices.length)).map(r => ({ id: r.id, kind: 'ar', number: r.number, status: 'open', due_date: r.due_date || null, total_cents: r.amount_cents, paid_cents: r.paid_cents, credited_cents: 0,
      job_id: r.job_id, job_code: r.job_code, contact_name: r.party, balance_cents: r.balance_cents, overdue: !!r.due_date && r.due_date < today })));
  }
  return { today, tasks, task_buckets: buckets, events: todays, week, jobs, open_jobs: openJobs.length, photos, leads, leads_hidden: !!vis || view !== 'manager', invoices, assigned_only: !!vis };
}

registerTool('field/home', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  const perms = await team.permFlags(s);
  if (!perms.jobs_view) return team.denied('jobs.view', 'Jobs home');
  const base = `/field/home?project=${s.projectId}`;
  let action = {};
  if (ctx.req.method === 'POST') {
    if (String(ctx.req.query.action || '') !== 'set-view') return { state: 'error', statusCode: 400, message: 'Unknown Field view action.' };
    try {
      await team.requirePerm(s, 'jobs.view', 'Changing your Field home view');
      await saveHomeView(s, String(ctx.req.query.view || ''));
      action = { redirect: `${base}&saved=set-view` };
    } catch (e) {
      if (!e.crm) throw e;
      action = { statusCode: e.statusCode || 403, flash: e.message, error: e.message };
    }
  }
  const savedView = await homeViewPreference(s);
  const view = HOME_VIEW_KEYS.has(String(ctx.req.query.view || '')) ? String(ctx.req.query.view) : (savedView || await defaultHomeView(s, perms));
  const members = await hw.teamMembers(s);
  const asUser = hw.asUserOf(ctx.req.query.as, members, { me: s.userId, canSwitch: !!perms.admin });
  const data = await homeData(s, { moneyView: !!perms.money_view, view, onlyAssignee: asUser.switched ? asUser.id : null, taskQuery: ctx.req.query.tq || '' });
  // lane E: follow-up cards, this-week card, upcoming tasks with search, recent job updates with quick filters, New menu
  const qy0 = ctx.req.query; const moneyOk = !!perms.money_view;
  const [prop, feedRaw] = await Promise.all([
    hw.proposalFollowUps(s).catch(() => ({ sent: { count: 0, cents: 0 }, viewed: { count: 0, cents: 0 } })),
    hw.recentJobUpdates(s).catch(() => []),
  ]);
  const overdue = (data.invoices || []).filter((i) => i.overdue);
  const cards = hw.followUpCards({ leads: data.leads.length, ...prop, overdue: { count: overdue.length, cents: overdue.reduce((a, i) => a + Number(i.balance_cents || 0), 0) } }, { projectId: s.projectId, moneyView: moneyOk, leadsHidden: data.leads_hidden });
  const feedGroups = hw.feedGroupsOf(qy0.feed);
  const feed = hw.filterFeed(feedRaw, feedGroups).slice(0, 25).map((e) => ({ id: e.id, job_id: e.job_id, job_code: e.job_code, address: e.address, kind: e.kind, group: hw.feedGroupOf(e.kind), said: moneyOk ? e.said : team.maskMoneyText(e.said), at: e.created_at }));
  Object.assign(data, {
    follow_ups: cards, new_menu: hw.homeNewMenu(s.projectId, perms),
    task_query: qy0.tq || '', feed, feed_groups: hw.FEED_GROUPS, feed_selected: feedGroups,
    members: perms.admin ? members.map((u) => ({ id: Number(u.id), name: u.name || u.email })) : [], as_user: asUser,
  });
  const tr = translator(ctx.req?.lang); // i18n-es-complete
  const kpis = [
    { label: tr('Tasks due'), value: data.tasks.length, sub: data.tasks.some(t => t.overdue) ? `${data.tasks.filter(t => t.overdue).length} ${tr('overdue')}` : undefined },
    { label: tr('Today'), value: data.events.length, sub: tr('calendar events') },
    { label: tr(view === 'tech' ? 'My assigned jobs' : 'Open jobs'), value: data.open_jobs ?? data.jobs.length },
    { label: tr('New photos'), value: data.photos.length },
  ];
  if (view === 'manager' && !data.leads_hidden) kpis.push({ label: tr('New leads'), value: data.leads.length, sub: tr('last 7 days') });
  if (view === 'manager' && data.invoices) kpis.push({ label: tr('Unpaid invoices'), value: data.invoices.length });
  return {
    state: 'ok', view: 'field-home', kpis,
    source: { name: 'RankHub tasks, calendar, photos, contacts and invoices (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { ...data, perms, money_hidden: !perms.money_view, home_view: view, home_views: HOME_VIEWS, scout_preview: await (async () => { try { const row = await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [ctx.workspace.id, `scout.preview.${ctx.project?.id}.${ctx.user?.id || 0}`]); return row?.v ? JSON.parse(row.v) : null; } catch { return null; } })() },
    ...action,
  };
}, { cost: 'local' });
