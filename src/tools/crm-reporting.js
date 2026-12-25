// CRM Dashboard and Reporting > Attribution + Appointment report (GHL lane batch B8, extended by parity lane 8).
// Standard view models (kpis + tables) so every page also works as a widget in Reports > Create, scheduled emails and share
// links. Our own rows only; $0 per load. The Dashboard is a per-user list of widgets (src/crm/dashboard-widgets.js,
// migration 276): add, remove and reorder them, filter by date range and pipeline, and email the result on a schedule
// through the existing report_email job (Reports > Schedules), with that path's own gates.
import { deniedPipelineIds } from '../crm/pipeline-access.js'; // W1.3
import { registerTool } from './registry.js';
import * as rpt from '../crm/reporting.js';
import * as dw from '../crm/dashboard-widgets.js';
import { appointmentReport, loadAppointments, filterOptions, BASES } from '../crm/appointment-report.js';
import * as w32 from '../crm/calendar-w32.js'; // lane B D-A2-032: per-calendar rights on the appointment report (CRM_CALENDAR_ACCESS_ALL)
import { attributionDetail, loadAttribution } from '../crm/attribution-report.js';
import { q, one } from '../db.js'; // r11-crm BUG-058
import { can } from '../field/team.js';
import { can as authCan } from '../security.js';
import { moneyLocked, applyCadence, SCHEDULE_CADENCES } from './reports.js';
import * as mail from '../integrations/mail.js';
import * as cw from '../crm/custom-widgets.js'; // wave 2 lane 18: widgets people build (GHL-014/015/016/377)
import { widgetIdOfKey } from '../crm/object-rules.js';
import * as D from '../crm/dashboards.js'; // W7.1: named dashboards, permissions, elements, settings
import * as R from '../crm/dashboard-rules.js';
import { contactOwnSql, crmOwnerOnly, visibleJobIds } from '../field/job-access.js'; // W7.1 GHL-023
import { config } from '../config.js'; // GHL parity lane D: each addition below reads its own flag
import * as LD from '../crm/dash-extras.js'; // lane D: recorded values (D-A1-078), custom themes (D-A1-080)
import { chartsAllowed, filterRowsOf, FILTER_ROWS } from '../crm/dash-extras-rules.js'; // lane D GHL-013: charts and filter rows

const money = dw.money;
// Plan ruling 21 (Marcos 2026-10-06): a login without money.view sees counts, never sums, as on the deals board.
// A render with no login (a share link, the emailed copy) uses ctx.moneyUserId, the login Reports renders money as
// (src/tools/reports.js: the signed-in viewer, else the report's creator); with neither, money is hidden.
const hidesMoney = async (s, ctx) => {
  const userId = s.userId || ctx?.moneyUserId || null;
  return userId ? !(await can({ ...s, userId }, 'money.view')) : true;
};
const HIDDEN = 'Hidden';
const pct = dw.fmtPct;
const source = (days, extra = {}) => ({ name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0, note: `last ${days} days`, ...extra });
const queryOf = (ctx) => ctx.req?.query || {};
const fail = (status, message) => { throw new dw.DashboardError(status, message); };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Runs a POSTed action through `actions` (name -> async fn); returns { action, result } or { action, error, statusCode }.
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req?.method !== 'POST') return {};
  const action = String(req.query?.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query || {}) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
const FLASH = {
  'add-widget': 'Widget added.', 'remove-widget': 'Widget removed.', 'move-up': 'Layout saved.', 'move-down': 'Layout saved.', 'reset-layout': 'Back to the standard dashboard.',
  'save-filters': 'Date range and pipeline saved as your default.', 'email-report': 'Saved.', 'duplicate-widget': 'Widget copied. Rename or change it in Dashboard widgets.',
};

// ---------- Dashboard ----------
async function pipelinesOf(s) {
  // W1.3: the dashboard picker lists the pipelines marked visible there (D-A1-068) that this login may use (GHL-103).
  const denied = new Set(await deniedPipelineIds(s));
  return (await q('SELECT id, name FROM crm_pipelines WHERE workspace_id=? AND project_id=? AND dashboard_visible=1 ORDER BY sort_order, id', [s.workspaceId, s.projectId])).filter((p) => !denied.has(Number(p.id))).map((p) => ({ id: Number(p.id), name: p.name }));
}

registerTool('crm/dashboard', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user?.id };
  // The layout belongs to the login looking at the page; a share link or the emailed copy shows its creator's layout.
  const ls = { ...s, userId: s.userId ?? ctx.moneyUserId ?? null };
  const query = queryOf(ctx);
  const interactive = !!ctx.req?.auth && !!ctx.user?.id;
  // W7.1 (GHL-019/020): ?d=<id> opens a named dashboard; no d (or 0) is the per-user "My dashboard" as before.
  const viewer = await D.userRow(ls, ls.userId);
  if (Number(query.d) > 0 && !viewer) return { state: 'empty', message: 'Dashboard not found.', statusCode: 404 };
  let dash;
  try { dash = await D.openDashboard(ls, viewer, query.d || 0); } catch (e) { if (!e.crm) throw e; return { state: 'empty', message: e.message, statusCode: e.statusCode || 404 }; }
  const canLayout = interactive && (!dash.named || D.canEdit(dash));
  const currentLayout = async () => (dash.named ? { widgets: dash.widgets, range: '', pipelineId: null } : dw.getLayout(ls));
  const persist = (l, widgets) => (dash.named ? D.saveNamedWidgets(ls, viewer, dash.id, widgets) : dw.saveLayout(ls, { widgets, range: l.range, pipelineId: l.pipelineId }));
  const edit = (action) => async (b) => { if (!canLayout) fail(403, 'You can view this dashboard but not change it.'); const l = await currentLayout(); return persist(l, D.editList(l.widgets, action, String(b.widget || ''), { allowEmpty: dash.named })); };

  const done = await perform(ctx, {
    'add-widget': edit('add'),
    'remove-widget': edit('remove'),
    'move-up': edit('up'),
    'move-down': edit('down'),
    'reset-layout': () => { if (dash.named) fail(400, 'Only My dashboard has a standard layout to go back to.'); return dw.resetLayout(ls); },
    // GHL-014: copy a custom widget and put the copy on this login's dashboard next to the original.
    'duplicate-widget': async (b) => {
      if (!authCan(ctx.req.auth, 'admin')) fail(403, 'Only an owner or admin can build widgets.');
      if (!canLayout) fail(403, 'You can view this dashboard but not change it.');
      const id = widgetIdOfKey(String(b.widget || ''));
      if (!id) fail(400, 'Only widgets you built can be copied.');
      const copy = await cw.duplicateWidget(ls, { widget_id: id });
      const l = await currentLayout();
      const at = l.widgets.indexOf(String(b.widget));
      const widgets = at < 0 ? [...l.widgets, copy.key] : [...l.widgets.slice(0, at + 1), copy.key, ...l.widgets.slice(at + 1)];
      return persist(l, widgets);
    },
    'save-filters': async (b) => {
      const pipeline = b.pipeline && b.pipeline !== 'all' ? Number(b.pipeline) : null;
      const quick = { user: b.quser, source: b.qsource, mine: b.qmine };
      if (dash.named) { if (!canLayout) fail(403, 'You can view this dashboard but not change it.'); return D.saveDashboardSettings(ls, viewer, dash.id, { range: dw.RANGE_KEYS.includes(b.range) ? b.range : '', pipeline, quick }); }
      const l = await dw.getLayout(ls);
      await D.saveDashboardSettings(ls, viewer, 0, { quick });
      return dw.saveLayout(ls, { widgets: l.widgets, range: dw.RANGE_KEYS.includes(b.range) ? b.range : '', pipelineId: pipeline });
    },
    'email-report': (b) => emailReport(ctx, ls, dash.named ? `crm/dashboard@${dash.id}` : 'crm/dashboard', b, dash),
  });

  const layout = dash.named ? { saved: true, widgets: dash.widgets, range: '', pipelineId: null } : await dw.getLayout(ls);
  const look = await D.loadSettings(ls, dash, viewer);
  const dset = look.dash;
  const savedRange = dash.named ? (dset.range || '') : layout.range;
  const savedPipeline = dash.named ? (dset.pipeline || null) : layout.pipelineId;
  const range = dw.RANGE_KEYS.includes(query.range) ? query.range : (savedRange || ctx.input?.range || '6m');
  const tz = dset.timezone || '';
  const win = dw.resolveWindowTz({ range, from: query.from, to: query.to }, tz);
  let pipelineId = null;
  if (query.pipeline === 'all') pipelineId = null;
  else if (query.pipeline) pipelineId = await dw.validPipelineId(s, query.pipeline);
  else if (savedPipeline) pipelineId = await dw.validPipelineId(s, savedPipeline);
  if (ctx.input) ctx.input.range = range; // the page's Trend selector shows the range actually used (saved default or asked)
  const hide = await hidesMoney(s, ctx);
  const pipelines = await pipelinesOf(s);
  const pipelineName = pipelines.find((p) => p.id === pipelineId)?.name || null;
  const cash = (c) => (hide ? HIDDEN : money(c));

  // GHL-022 / GHL-023: quick filters (one owner, one lead source) and the "only my records" switch. A login limited to its own
  // records is narrowed by the helpers whatever is asked; the switch narrows anyone further, never wider.
  const savedQuick = R.normalizeQuick(dset.quick);
  const quick = (query.quser !== undefined || query.qsource !== undefined || query.qmine !== undefined) ? R.normalizeQuick({ user: query.quser, source: query.qsource, mine: query.qmine }) : savedQuick;
  const sc = quick.mine && s.userId ? { ...s, forceCrmOwn: true } : s;
  const tokens = await D.tokenContext(s, viewer, ctx.project);
  const elements = await D.listElements(ls, dash, viewer);
  const showEmpty = query.show_empty === '1'; // pipelines rebuild: zero stages/empty pipelines hidden unless asked
  const { sections, deals } = await dw.buildSections(sc, layout.widgets, { win, pipelineId, hide, quick, tz, settings: look.widgets, tokens, elements, showEmpty });
  const customAll = await cw.listWidgets(s);
  const keyNumbers = sections.find((x) => x.key === 'key_numbers');
  if (keyNumbers) {
    const d = await rpt.dashboard(sc, range);
    // BUG-058: 'New contacts' leaves out archived contacts (src/crm/reporting.js counts them; recounted here so the shared module stays untouched).
    const from = new Date(Date.now() - d.days * 86400000);
    const live = ' AND merged_into_id IS NULL AND archived_at IS NULL AND created_at>=?';
    const mineC = await contactOwnSql(sc, 'crm_contacts'); // W7.1 GHL-023: this recount obeys the same only-my-records rule as the rest
    d.newContacts = Number((await q(`SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND project_id=?${live}${mineC.sql}`, [s.workspaceId, s.projectId, from, ...mineC.args]))[0]?.n || 0);
    const tag = pipelineName ? `pipeline: ${pipelineName}` : '';
    let { openDeals, won, winRate } = d;
    if (pipelineId) { // the deal figures follow the pipeline filter; everything else on this card is project-wide
      const f = dw.dealFigures(deals, win);
      openDeals = { count: f.open.count, cents: f.open.cents }; won = { count: f.won.count, cents: f.won.cents, closedAssumed: f.won.assumed }; winRate = f.winRate;
    }
    keyNumbers.kpis = [
      { label: 'New contacts', value: d.newContacts, sub: `last ${d.days} days` },
      { label: 'Open pipeline', value: cash(openDeals.cents), sub: `${openDeals.count} opportunities${tag ? `, ${tag}` : ''}`, href: pipelineId ? `/crm/opportunities?project=${ctx.project.id}&pipeline_id=${pipelineId}` : `/crm/opportunities?project=${ctx.project.id}` },
      { label: 'Won', value: cash(won.cents), sub: `${won.count} deals by closing date${won.closedAssumed ? `, ${won.closedAssumed} with an assumed closing date` : ''}${tag ? `, ${tag}` : ''}` }, // repair-09
      { label: 'Win rate', value: pct(winRate), sub: 'won / (won + lost)' },
      { label: 'Show rate', value: pct(d.appointments.showRate), sub: `${d.appointments.showed} showed, ${d.appointments.noshow} no-show` },
      { label: 'Overdue tasks', value: d.overdueTasks },
      { label: 'Unread conversations', value: d.unread },
      { label: 'Reviews', value: d.reviews.count, sub: d.reviews.average == null ? 'no rating yet' : `avg ${d.reviews.average}` },
      ...(hide ? [] : [{ label: 'Invoices owed', value: money(d.owedCents) }, { label: 'Payments recorded', value: money(d.collectedCents), sub: `last ${d.days} days` }]),
    ];
  }
  // GHL parity lane D D-A1-078 (CRM_DASH_KPI_HISTORY): open-now and custom metric figures get a trend against the value this
  // dashboard recorded on an earlier day of the window. Recorded and shown only for a signed-in viewer on an unfiltered view
  // that sees every record, every pipeline and every job, and money, so a recorded value is the plain whole-project figure. A
  // member denied a pipeline or limited to some jobs sees smaller deal figures: they neither record nor get a badge.
  if (config.crm.dashKpiHistory && interactive && !hide && !pipelineId && !quick.user && !quick.source && !quick.mine && (await crmOwnerOnly(s)) == null
    && (await deniedPipelineIds(s)).length === 0 && (await visibleJobIds(s)) == null) {
    await LD.applyKpiHistory(s, { dashId: dash.id, ownerUserId: dash.named ? 0 : s.userId, sections, look: look.widgets, win });
  }
  // D-A1-095: preview any catalogue widget with the dashboard's own window and filters before adding it.
  let preview = null;
  const previewKey = String(query.preview || '');
  if (interactive && previewKey && previewKey !== 'key_numbers' && (dw.WIDGET_KEYS.includes(previewKey) || widgetIdOfKey(previewKey))) {
    preview = (await dw.buildSections(sc, [previewKey], { win, pipelineId, hide, quick, tz, tokens })).sections[0] || null;
  }
  const kpis = sections.flatMap((x) => x.kpis);
  const tables = sections.flatMap((x) => x.tables);
  const leadSources = interactive ? (await q("SELECT DISTINCT source FROM crm_contacts WHERE workspace_id=? AND project_id=? AND source<>'' AND merged_into_id IS NULL ORDER BY source LIMIT 100", [s.workspaceId, s.projectId])).map((r) => r.source) : [];
  const members = interactive ? await q('SELECT u.id, u.name, u.email FROM users u WHERE u.workspace_id=? ORDER BY u.name, u.email LIMIT 200', [s.workspaceId]) : [];
  const users = members.map((u) => ({ id: Number(u.id), name: u.name || u.email }));
  const headFields = [
    { type: 'select', name: 'pipeline', label: 'Pipeline', value: pipelineId || 'all', options: [{ value: 'all', label: 'All pipelines' }, ...pipelines.map((p) => ({ value: p.id, label: p.name }))] },
    ...(dash.id ? [{ type: 'hidden', name: 'd', value: dash.id }] : []),
  ];
  if (interactive) headFields.push(
    { type: 'select', name: 'quser', label: 'Owner', value: quick.user || '', options: [{ value: '', label: 'Everyone' }, ...users.map((u) => ({ value: u.id, label: u.name }))] },
    { type: 'select', name: 'qsource', label: 'Lead source', value: quick.source || '', options: [{ value: '', label: 'All sources' }, ...leadSources.map((s) => ({ value: s, label: s }))] },
    { type: 'checkbox', name: 'qmine', label: 'Only my records', value: quick.mine },
  );
  const mayExp = D.mayExport(dash, viewer?.role);
  const exportFilters = new URLSearchParams({ project: String(ctx.project.id), range, pipeline: String(pipelineId || 'all') });
  if (dash.id) exportFilters.set('d', String(dash.id));
  for (const key of ['from', 'to', 'quser', 'qsource', 'qmine']) {
    if (query[key] !== undefined) exportFilters.set(key, String(query[key]));
  }
  const vm = {
    state: 'ok',
    view: 'crm-dashboard',
    kpis, tables,
    headMethod: 'get', headFields,
    canExport: mayExp,
    source: source(win.days),
    computed: 'Counts and sums of this project\'s CRM rows inside the selected window (Trend) and, where set, the pipeline filter. Open pipeline and invoices owed are current totals. Win rate counts deals closed in the window that are won, lost or abandoned. Show rate = showed / (showed + no-show). Opportunity status and value date a deal by when its status was set: the closing date for won, lost and abandoned, the creation date for open. Conversion and Funnel start from contacts created in the window and count what is true today (no stage history is stored). Days to win use recorded closing dates only. Key numbers other than the deal figures cover all pipelines.',
    extra: {
      interactive, range, rangeKeys: dw.RANGE_KEYS, pipelineId, pipelines, pipelineName, showEmpty,
      sections: sections.map(({ key, title, kpis: k, tables: t, note, ...rest }) => ({ key, title, kpis: k, tables: t, note, custom: !!widgetIdOfKey(key), ...rest })),
      canBuild: interactive && authCan(ctx.req.auth, 'admin'),
      layout: { saved: layout.saved, widgets: layout.widgets, savedRange, savedPipelineId: savedPipeline },
      available: [...dw.WIDGETS, ...customAll.map((w) => ({ key: w.key, title: w.title, blurb: w.kind === 'table' ? 'A table you built.' : 'A metric you built.', category: 'Yours' }))].filter((w) => !layout.widgets.includes(w.key)),
      titles: Object.fromEntries(dw.WIDGETS.map((w) => [w.key, w.title])),
      canEmail: interactive && authCan(ctx.req.auth, 'publish') && mayExp, cadences: SCHEDULE_CADENCES, smtp: mail.isConfigured(), emailKind: 'dashboard',
      // W7.1
      dash: { id: dash.id, name: dash.name, named: dash.named, level: dash.access.level, canExport: mayExp, perms: dash.perms || [] },
      dashboards: interactive ? (await D.listDashboards(ls, viewer)).map((d) => ({ id: d.id, name: d.name })) : [],
      canLayout, canShare: interactive && dash.named && dash.access.level === 'full',
      look: Object.fromEntries(look.widgets), dashSettings: dset, quick, quickSaved: savedQuick, tz, theme: dset.theme || '',
      users, leadSources,
      themes: R.THEMES, charts: chartsAllowed(config.crm.dashFilterBuilder), tzList: R.COMMON_TIMEZONES, tokenHelp: R.TOKEN_HELP, sizes: R.SIZES, stickyColors: R.STICKY_COLORS,
      preview, previewKey: preview ? previewKey : '', categories: [...new Set([...dw.WIDGETS.map((w) => w.category || 'Core'), 'Yours'])],
      // GHL parity lane D: custom themes (D-A1-080), point-and-click filter rows (GHL-013), the resize handle (D-A1-096)
      ...(await laneD(s, ctx, { interactive, canLayout, sections, look })),
      exportHref: mayExp ? `/crm/export/dashboard.csv?${exportFilters}` : '',
    },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result;
    vm.flash = typeof done.result === 'string' ? done.result : (FLASH[done.action] || 'Saved.');
    vm.redirect = `/crm/dashboard?${new URLSearchParams({ project: String(ctx.project.id), ...(dash.id ? { d: String(dash.id) } : {}), saved: done.action })}`;
  }
  return vm;
}, { cost: 'local' });

// GHL parity lane D additions to the Dashboard view model; with every lane D flag off this adds nothing.
async function laneD(s, ctx, { interactive, canLayout, sections, look }) {
  if (!config.crm.dashFilterBuilder && !config.crm.dashResize && !config.crm.dashCustomThemes) return {};
  const out = { filterBuilder: config.crm.dashFilterBuilder, resize: config.crm.dashResize && interactive && canLayout, customThemesOn: config.crm.dashCustomThemes, customThemes: {}, themeList: [], filterCols: {}, filterRows: {}, filterRowCount: FILTER_ROWS };
  if (config.crm.dashCustomThemes) {
    out.themeList = await LD.listThemes(s);
    out.customThemes = Object.fromEntries(out.themeList.map((t) => [t.key, { name: t.name, accent: t.accent, soft: t.soft }]));
    out.canTheme = interactive && authCan(ctx.req.auth, 'admin');
  }
  if (config.crm.dashFilterBuilder && interactive && canLayout) {
    for (const sec of sections) {
      const id = widgetIdOfKey(sec.key);
      if (!id) continue;
      try {
        const w = await cw.readWidget(s, id);
        if (!['table', 'metric'].includes(w.kind) || !w.config.source) continue;
        const opts = await cw.sourceOptions(s, w.config.source);
        out.filterCols[sec.key] = R.filterColumns(w.config.source, opts.fields).map(({ key, label, ops, type }) => ({ key, label, ops, type }));
        out.filterRows[sec.key] = filterRowsOf(look.widgets.get(sec.key)?.filter || null);
      } catch (e) { if (!e.crm) throw e; }
    }
  }
  return out;
}

// Email a CRM report on a schedule: the report is a normal Reports row (reports table) so it goes out through the same
// report_email job, SMTP configuration, recipient check, publish permission and CRM-money lock as every other report.
async function emailReport(ctx, ls, toolKey, b, dash = null) {
  const auth = ctx.req?.auth;
  if (!auth || !authCan(auth, 'publish')) fail(403, 'Emailing a report on a schedule needs the publish permission.');
  const schedule = SCHEDULE_CADENCES.includes(b.schedule) ? b.schedule : 'none';
  const recipient = String(b.recipient || '').trim().slice(0, 191);
  if (recipient && !EMAIL_RE.test(recipient)) fail(400, 'The recipient is not an email address.');
  if (schedule !== 'none' && !recipient) fail(400, 'Add a recipient email address to schedule this report.');
  const widgets = JSON.stringify([toolKey]);
  if (await moneyLocked({ widgets }, ctx.user, ctx.workspace.id)) fail(403, 'This report shows CRM money. Your role cannot see money (money.view), so its email is for a role that can. Ask the workspace owner to change your role on Team.');
  if (dash?.named && !(dash.access.canExport || authCan(auth, 'admin'))) fail(403, 'Emailing a dashboard needs export access to it.'); // W7.1 D-A1-099: a scheduled email is an export
  const name = dash?.named ? `CRM dashboard: ${dash.name} (emailed)`.slice(0, 120) : toolKey === 'crm/dashboard' ? 'CRM dashboard (emailed)' : 'Appointment report (emailed)';
  let row = await one('SELECT id FROM reports WHERE workspace_id=? AND project_id=? AND created_by=? AND name=? ORDER BY id LIMIT 1', [ctx.workspace.id, ctx.project.id, ctx.user.id, name]);
  if (!row) {
    const r = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule, recipient, created_by) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)', [ctx.workspace.id, ctx.project.id, name, widgets, 'none', null, ctx.user.id]);
    row = { id: Number(r.insertId) };
  }
  const msg = await applyCadence(ctx.workspace, row.id, schedule, recipient || null);
  return `${msg}${schedule !== 'none' && !mail.isConfigured() ? ' SMTP is not configured on this server, so nothing is sent until it is.' : ''} Manage it on Reports > Schedules.`;
}

// ---------- Attribution ----------
registerTool('crm/attribution', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user?.id };
  const query = queryOf(ctx);
  const model = ctx.input?.tab === 'latest' ? 'latest' : 'first';
  let win;
  try { win = dw.resolveWindow({ range: ctx.input?.range || '6m', from: query.from, to: query.to }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const pipelineId = query.pipeline && query.pipeline !== 'all' ? await dw.validPipelineId(s, query.pipeline) : null;
  const hide = await hidesMoney(s, ctx);
  const data = await loadAttribution(s, win, pipelineId);
  const a = attributionDetail(data.contacts, data.subs, data.deals);
  const rows = model === 'first' ? a.first : a.latest;
  const totals = rows.reduce((t, r) => ({ leads: t.leads + r.leads, won: t.won + r.won, cents: t.cents + r.wonCents }), { leads: 0, won: 0, cents: 0 });
  const label = win.custom ? `${win.from.toISOString().slice(0, 10)} to ${win.to ? win.to.toISOString().slice(0, 10) : 'today'}` : `last ${win.days} days`;
  const valueCol = hide ? [] : [{ key: 'value', label: 'Won value', align: 'right' }];
  const money2 = (rs) => rs.map(({ wonCents, ...r }) => (hide ? r : { ...r, wonCents, value: money(wonCents) }));
  return {
    state: 'ok',
    actions: [{ label: 'AI summary', href: `/crm/ai-employee?project=${s.projectId}&tab=plan#dashboard-summary` }], // GHL wave 2 lane 14: Dashboard AI
    headMethod: 'get',
    headFields: [
      { type: 'select', name: 'pipeline', label: 'Pipeline (deals)', value: pipelineId || 'all', options: [{ value: 'all', label: 'All pipelines' }, ...(await pipelinesOf(s)).map((p) => ({ value: p.id, label: p.name }))] },
      { type: 'date', name: 'from', label: 'From (overrides Trend)', value: win.custom ? win.from.toISOString().slice(0, 10) : '' },
      { type: 'date', name: 'to', label: 'To', value: win.custom && win.to ? win.to.toISOString().slice(0, 10) : '' },
    ],
    flash: rows.length ? undefined : 'No contacts in this window yet. Leads from forms carry their UTM source and referring site.',
    tabs: [{ key: 'first', label: 'First touch' }, { key: 'latest', label: 'Latest touch' }],
    kpis: [{ label: 'Leads', value: totals.leads, sub: label }, { label: 'Won deals', value: totals.won }, ...(hide ? [] : [{ label: 'Won value', value: money(totals.cents) }]), { label: 'Model', value: model === 'first' ? 'First touch' : 'Latest touch' }, { label: 'Leads whose channel changed', value: a.changed, sub: `of ${a.withForm} with a form submission` }],
    tables: [
      { title: `Leads by channel (${model} touch)`, columns: [{ key: 'channel', label: 'Channel' }, { key: 'leads', label: 'Leads', kind: 'int' }, { key: 'opportunities', label: 'Opportunities', kind: 'int' }, { key: 'won', label: 'Won', kind: 'int' }, ...valueCol], rows: money2(rows) },
      { title: 'Forms and surveys', columns: [{ key: 'title', label: 'Form' }, { key: 'type', label: 'Type' }, { key: 'submissions', label: 'Submissions', kind: 'int' }, { key: 'won', label: 'Won', kind: 'int' }], rows: data.forms },
      { title: 'First touch vs latest touch', columns: [{ key: 'channel', label: 'Channel' }, { key: 'first', label: 'First touch', kind: 'int' }, { key: 'latest', label: 'Latest touch', kind: 'int' }, { key: 'shift', label: 'Change', kind: 'int' }], rows: a.compare },
      { title: 'Campaigns (first touch)', columns: [{ key: 'campaign', label: 'Campaign' }, { key: 'leads', label: 'Leads', kind: 'int' }, { key: 'opportunities', label: 'Opportunities', kind: 'int' }, { key: 'won', label: 'Won', kind: 'int' }, { key: 'conversion', label: 'Lead to won', align: 'right' }, ...valueCol], rows: money2(a.campaigns), note: a.campaigns.length ? undefined : 'No form submission in this window carried a campaign.' },
    ],
    source: source(win.days),
    computed: 'Channel = the UTM source (and medium) the public form saw, else the referring site, else "direct". First touch uses each contact\'s earliest submission, latest touch the most recent one. Contacts without a form submission are grouped by how they were created (manual, import, booking). Won value sums won opportunities of those contacts. Add from=YYYY-MM-DD and to=YYYY-MM-DD for a custom window and pipeline=<id> to count only one pipeline\'s opportunities.',
  };
}, { cost: 'local' });

// ---------- Appointment report ----------
const dayStr = (d) => (d ? d.toISOString().slice(0, 10) : '');
registerTool('crm/appointment-report', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user?.id };
  const query = queryOf(ctx);
  const ls = { ...s, userId: s.userId ?? ctx.moneyUserId ?? null };
  const done = await perform(ctx, { 'email-report': (b) => emailReport(ctx, ls, 'crm/appointment-report', b) });
  let win;
  try { win = dw.resolveWindow({ range: ctx.input?.range || '6m', from: query.from, to: query.to }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const basis = BASES.includes(query.basis) ? query.basis : 'start';
  const opts = await filterOptions(s);
  // Lane B D-A2-032 (CRM_CALENDAR_ACCESS_ALL): someone who is not an owner or admin counts only the calendars and appointments they may read.
  // A stored or emailed render has no session: the right to see everything then comes from the person it runs as (ctx.moneyUserId: the viewer, else the report's creator).
  let limited = false; let as = ls;
  if (w32.accessAllOn()) {
    if (ctx.req?.auth) limited = !authCan(ctx.req.auth, 'admin');
    else {
      // The owner's API run of a stored report passes the synthetic owner (id 0) as ctx.user; the person it runs as is ctx.moneyUserId (the viewer, else the creator), so 0 is never a user.
      const runAs = ctx.moneyUserId ?? (s.userId || null); as = { ...s, userId: runAs };
      const who = runAs ? await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [runAs, s.workspaceId]) : null; limited = !['owner', 'admin'].includes(who?.role);
    }
  }
  if (limited) { const seen = await w32.visibleCalendars(as, opts.calendars, false); opts.calendars = opts.calendars.filter((c) => seen.some((x) => x.id === c.id)); }
  const calendarId = opts.calendars.find((c) => c.id === Number(query.calendar))?.id || null;
  const userId = opts.users.find((u) => u.id === Number(query.user))?.id || null;
  let rows = await loadAppointments(s, { win, basis, calendarId, userId });
  if (limited) rows = await w32.keepReadable(as, rows, { isAdmin: false });
  const r = appointmentReport(rows);
  const label = win.custom ? `${dayStr(win.from)} to ${win.to ? dayStr(win.to) : 'today'}` : `last ${win.days} days`;
  const statusCols = [{ key: 'booked', label: 'Booked', kind: 'int' }, { key: 'confirmed', label: 'Confirmed', kind: 'int' }, { key: 'showed', label: 'Showed', kind: 'int' }, { key: 'noshow', label: 'No-show', kind: 'int' }, { key: 'cancelled', label: 'Cancelled', kind: 'int' }, { key: 'showRate', label: 'Show rate', align: 'right' }];
  const vm = {
    state: 'ok', view: 'crm-appointments', headMethod: 'get',
    flash: rows.length ? undefined : 'No appointments in this window.',
    kpis: [
      { label: 'Booked', value: r.total.booked, sub: `${basis === 'added' ? 'created' : 'starting'} in ${label}` },
      { label: 'Confirmed', value: r.total.confirmed }, { label: 'Showed', value: r.total.showed }, { label: 'No-show', value: r.total.noshow }, { label: 'Cancelled', value: r.total.cancelled },
      { label: 'Show rate', value: pct(r.total.showRate), sub: 'showed / (showed + no-show)' }, { label: 'Cancelled share', value: pct(r.total.cancelRate), sub: 'cancelled / booked' },
    ],
    tables: [
      { title: 'Outcomes', columns: [{ key: 'outcome', label: 'Outcome' }, { key: 'count', label: 'Appointments', kind: 'int' }, { key: 'share', label: 'Share', align: 'right' }], rows: r.outcomes },
      { title: 'By calendar', columns: [{ key: 'calendar', label: 'Calendar' }, ...statusCols], rows: r.byCalendar },
      { title: 'By owner', columns: [{ key: 'user', label: 'Owner' }, ...statusCols], rows: r.byUser },
      { title: 'Calendars with cancellations', columns: [{ key: 'calendar', label: 'Calendar' }, { key: 'cancelled', label: 'Cancelled', kind: 'int' }, { key: 'booked', label: 'Booked', kind: 'int' }, { key: 'cancelRate', label: 'Cancelled share', align: 'right' }], rows: r.cancellations },
      { title: 'Most popular days', columns: [{ key: 'day', label: 'Day (calendar time zone)' }, { key: 'booked', label: 'Appointments', kind: 'int' }], rows: r.days },
      { title: 'Booked through', columns: [{ key: 'source', label: 'Source' }, { key: 'count', label: 'Appointments', kind: 'int' }], rows: r.sources },
      { title: 'Appointments', columns: [{ key: 'id', label: 'ID' }, { key: 'start', label: 'Starts (UTC)' }, { key: 'calendar', label: 'Calendar' }, { key: 'contact', label: 'Contact' }, { key: 'owner', label: 'Owner' }, { key: 'status', label: 'Status' }, { key: 'source', label: 'Source' }], rows: rows.slice(0, 500).map((a) => ({ id: a.id, start: new Date(a.start).toISOString().slice(0, 16).replace('T', ' '), calendar: a.calendar, contact: a.contact, owner: a.user, status: a.status === 'noshow' ? 'no-show' : a.status, source: a.source })), note: rows.length > 500 ? `First 500 of ${rows.length}.` : undefined },
    ],
    source: source(win.days),
    computed: 'Counts of this project\'s appointment rows. "Starting" dates by the appointment time, "created" by the day it was booked. The owner is the person the appointment is assigned to, else the calendar owner. Show rate = showed / (showed + no-show); future and confirmed appointments are not counted in it. Days use each calendar\'s time zone. Reschedules are not shown: moving an appointment keeps no history.',
    headFields: [
      { type: 'select', name: 'calendar', label: 'Calendar', value: calendarId || '', options: [{ value: '', label: 'All calendars' }, ...opts.calendars.map((c) => ({ value: c.id, label: c.name }))] },
      { type: 'select', name: 'user', label: 'Owner', value: userId || '', options: [{ value: '', label: 'Everyone' }, ...opts.users.map((u) => ({ value: u.id, label: u.name }))] },
      { type: 'select', name: 'basis', label: 'Date is', value: basis, options: [{ value: 'start', label: 'Appointment time' }, { value: 'added', label: 'Date booked' }] },
      { type: 'date', name: 'from', label: 'From (overrides Trend)', value: win.custom ? dayStr(win.from) : '' },
      { type: 'date', name: 'to', label: 'To', value: win.custom && win.to ? dayStr(win.to) : '' },
    ],
    extra: {
      interactive: !!ctx.req?.auth && !!ctx.user?.id, ...opts, calendarId, userId, basis, from: win.custom ? dayStr(win.from) : '', to: win.custom && win.to ? dayStr(win.to) : '', range: win.range,
      canEmail: !!ctx.req?.auth && !!ctx.user?.id && authCan(ctx.req.auth, 'publish'), cadences: SCHEDULE_CADENCES, smtp: mail.isConfigured(), emailKind: 'appointments',
    },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = typeof done.result === 'string' ? done.result : 'Saved.'; vm.redirect = `/crm/appointment-report?${new URLSearchParams({ project: String(ctx.project.id), saved: 'email-report' })}`; }
  return vm;
}, { cost: 'local' });
