// src/tools/grow-ops.js — Grow ops set, Classic twins (/grow/<slug>) of the ROS Grow
// ops surfaces. Every handler is a thin Classic mount over the SAME service module
// the ROS route calls — no duplicate business logic:
//   scorecard      src/ros/weekly-routes.js        -> loadWeekly / updateWeekly (weekly-scorecard.js)
//   website-health src/ros/website-health-routes.js -> readWebsiteHealth / saveWebsiteAction (seo/website-actions.js)
//   report         src/ros/ros-hub-pages-plugin.js  -> readAgencyReport (seo/agency-report.js)
//   market         src/ros/ros-market-routes.js     -> readMarketPage / saveMarketSchedule (seo/market-history.js)
//   licenses       src/ros/ros-license-routes.js    -> licenseRegister / saveLicense (ros/license-store.js)
//   hiring         src/ros/hiring-routes.js         -> readHiring / saveHiring (ros/hiring-store.js) + hiring-model.js
//   fleet          src/ros/fleet-plugin.js         -> readFleet / changeFleet (ros/fleet-care.js)
//   production     src/field/production-review-routes.js -> productionReview (field/production-review.js)
//   fence          src/field/fence-routes.js        -> public/fence-math.js (shared math) + fenceCsv (field/fence-model.js)
//   learn          src/learn/routes.js              -> personal / cohort / record / courseFor (learn/session.js),
//                                                      career / assignments (learn/fieldwork.js), challengeRead / challengeWrite
// Gating mirrors each ROS route: directOwner(req.auth) plus the same app / money /
// team checks, expressed with the Classic ctx (req.auth, workspace, project, user).
// Classic scope flags come from the owner role or req.packScope when the request
// carries one (the tool page itself does not mount packScope); the services
// re-verify the owner and permissions in the database on every call regardless.
// Exports: licenses calendar.ics / register.csv stay on the still-mounted ROS
// routes (linked from the Classic page, owner session) — never faked here. The
// fence CSV is produced on POST action=csv by returning the fence table, so the
// tool page's own ?format=csv&table=0 export carries the same rows fenceCsv writes.
import { registerTool } from './registry.js';
import { directOwner } from '../launch/feature-panel.js';
import { appsFor } from '../entitlements.js';
import { loadWeekly, updateWeekly, eventText } from '../ros/weekly-scorecard.js';
import { decimal, describe, directions, results, units } from '../ros/weekly-metrics.js';
import { readWebsiteHealth, saveWebsiteAction } from '../seo/website-actions.js';
import { readAgencyReport } from '../seo/agency-report.js';
import { readMarketPage, saveMarketSchedule } from '../seo/market-history.js';
import { licenseRegister, saveLicense } from '../ros/license-store.js';
import { states, references, levels, statuses } from '../ros/license-directory.js';
import { types, cycles, industries, phases, planChecks, researchLinks } from '../ros/license-research.js';
import { readHiring, saveHiring } from '../ros/hiring-store.js';
import { choices, sections, prefill, afterDays } from '../ros/hiring-model.js';
import { readFleet, changeFleet } from '../ros/fleet-care.js';
import { productionReview } from '../field/production-review.js';
import { maxRuns, readFenceForm, runCount, fenceSketch, priceNames, formatCents } from '../../public/fence-math.js';
import { fenceCsv } from '../field/fence-model.js';
import { courses, courseFor, personal, cohort, record } from '../learn/session.js';
import { lessons } from '../learn/lessons.js';
import { topics, paths, career, assignments } from '../learn/fieldwork.js';
import { challengeRead, challengeWrite } from '../learn/challenges/store.js';
import { gameShelf } from '../learn/resume.js';
import { comingSoon } from '../learn/coming-soon.js';
import { can } from '../security.js';

const src = () => ({ name: 'RankHub database', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. Grow pages run on the selected project.', source: src() });
const denied = () => ({ state: 'error', statusCode: 403, message: 'Owner access required. This page is owner-only, like its ROS twin.', source: src() });
const actionOf = (ctx) => (ctx.req.method === 'POST' ? String(ctx.req.query?.action || '') : '');
const bodyOf = (ctx) => { const { project, _csrf, ...rest } = ctx.req.query || {}; return rest; };
const isOwner = (ctx) => directOwner(ctx.req.auth || { kind: 'session', user: ctx.user, workspace: ctx.workspace });
const scopeOf = (ctx) => {
  const pack = ctx.req.packScope || {};
  const owner = ctx.user?.role === 'owner';
  return {
    workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id,
    role: ctx.user?.role, timezone: ctx.workspace.timezone || 'UTC',
    canMoney: pack.canMoney ?? owner, canManageTeam: pack.canManageTeam ?? owner,
    canEditMoney: pack.canEditMoney ?? owner,
  };
};
const crmErr = (e) => ({ state: 'error', statusCode: e.statusCode || 400, message: e.message, source: src() });
const usd = (cents) => (cents == null ? '—' : '$' + (Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

/** Owner + apps gate shared by the surfaces whose ROS guard checks both. Returns a vm or null. */
async function ownerApps(ctx, apps) {
  if (!isOwner(ctx)) return denied();
  // The app sets req.apps on every authenticated request (appsForRequest in
  // src/app.js); fall back to the same appsFor() the ROS guards call.
  const enabled = typeof ctx.req.apps?.has === 'function' ? ctx.req.apps : await appsFor(ctx.workspace.id);
  if (apps.some((a) => !enabled.has(a))) return { state: 'needs', statusCode: 403, message: 'That app is not enabled for this workspace.', needs: { what: apps.join(' + ') + ' app', how: 'Settings > Apps' }, source: src() };
  return null;
}

// ------------------------------------------------------------------ Weekly Scorecard
registerTool('grow/scorecard', async (ctx) => {
  if (!ctx.project) return noProject();
  const blocked = await ownerApps(ctx, ['crm', 'field']);
  if (blocked) return blocked;
  const s = scopeOf(ctx);
  if (!s.canMoney || !s.canManageTeam) return denied();
  let flash = '';
  if (ctx.req.method === 'POST') {
    try { await updateWeekly(s, bodyOf(ctx)); flash = 'Scorecard saved.'; }
    catch (e) { if (!e.crm) throw e; return crmErr(e); }
  }
  const data = await loadWeekly(s);
  const key = String(ctx.req.query?.metric ?? data.attention[0] ?? '');
  const item = data.metrics.find((m) => m.key === key) || data.metrics[0];
  const week = String(ctx.req.query?.week ?? '');
  const cell = [item.current, ...item.cells].find((c) => c.week === week) || item.cells[0] || item.current;
  return {
    state: 'ok', view: 'grow-scorecard', flash: flash || undefined, source: src(),
    kpis: [
      { label: 'Met', value: data.summary.hits }, { label: 'Missed', value: data.summary.misses },
      { label: 'Missing', value: data.summary.missing }, { label: 'No goal', value: data.summary.unset },
      { label: 'Open follow-ups', value: data.actions.length }, { label: 'Overdue follow-ups', value: data.summary.overdue },
    ],
    extra: { data, item, cell, describe, decimal, results, directions, units, eventText, due: data.today },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Website Health
const HEALTH_FILTERS = { all: 'All checks', urgent: 'Urgent', review: 'Review', unknown: 'No evidence', pass: 'Passing', open: 'Open fixes', overdue: 'Overdue' };
const HEALTH_PRIORITY = ['urgent', 'review', 'unknown', 'pass'];
// Presentation filter only (the ROS route's filtered() is not exported): same
// rules — retired open tasks surface as a "Previous website" site, open/overdue
// filter on the task flags, rows sort by due date then status priority.
function healthFiltered(report, filter) {
  const sites = report.sites.map((site) => ({ ...site, checks: [...site.checks] }));
  for (const task of report.retired || []) {
    sites.push({ key: task.site, label: 'Previous website · ' + String(task.site).slice(0, 8), checks: [{ id: task.check, label: task.check, status: 'retired', source: 'Saved work', detail: 'The original site or check is no longer available.', action: 'Close this item once you have reviewed the change.', task }] });
  }
  return sites.map((site) => ({
    ...site,
    checks: site.checks
      .filter((c) => filter === 'all' || filter === c.status || (['open', 'overdue'].includes(filter) && c.task?.[filter]))
      .sort((a, b) => {
        if (filter === 'open' || filter === 'overdue') { const d = String(a.task?.due || '9999-99-99').localeCompare(String(b.task?.due || '9999-99-99')); if (d) return d; }
        return HEALTH_PRIORITY.indexOf(a.status) - HEALTH_PRIORITY.indexOf(b.status);
      }),
  })).filter((s) => s.checks.length);
}

registerTool('grow/website-health', async (ctx) => {
  if (!ctx.project) return noProject();
  const blocked = await ownerApps(ctx, ['seo']);
  if (blocked) return blocked;
  const s = scopeOf(ctx);
  let flash = '';
  if (ctx.req.method === 'POST') {
    const body = bodyOf(ctx);
    body.confirm = body.confirm === '1' || body.confirm === true || body.confirm === 'true';
    if (typeof body.revision === 'string' && /^(0|[1-9]\d*)$/.test(body.revision)) body.revision = Number(body.revision);
    if (body.due === '') body.due = null;
    try { await saveWebsiteAction(s, body); flash = 'Fix queue saved.'; }
    catch (e) { if (!e.crm) throw e; return crmErr(e); }
  }
  const report = await readWebsiteHealth(s);
  const filter = Object.hasOwn(HEALTH_FILTERS, ctx.req.query?.filter) ? ctx.req.query.filter : 'all';
  const sites = healthFiltered(report, filter);
  return {
    state: 'ok', view: 'grow-website-health', flash: flash || undefined, source: src(),
    kpis: [
      { label: 'Urgent', value: report.summary.urgent }, { label: 'Review', value: report.summary.review },
      { label: 'No evidence', value: report.summary.unknown }, { label: 'Passing', value: report.summary.pass },
      { label: 'Open fixes', value: report.summary.open }, { label: 'Overdue', value: report.summary.overdue },
    ],
    tables: [{
      title: 'Website checks', note: 'Export this table (format=csv) for the same rows the ROS CSV download carries.',
      columns: [{ key: 'site', label: 'Website' }, { key: 'label', label: 'Check' }, { key: 'status', label: 'Status' }, { key: 'detail', label: 'Evidence' }, { key: 'source', label: 'Source' }, { key: 'observedAt', label: 'Observed' }, { key: 'action', label: 'Next step' }, { key: 'taskStatus', label: 'Fix status' }, { key: 'due', label: 'Due (UTC)' }],
      rows: sites.flatMap((site) => site.checks.map((c) => ({ site: site.label, label: c.label, status: c.status, detail: c.detail, source: c.source, observedAt: c.observedAt || '', action: c.action || '', taskStatus: c.task?.status || '', due: c.task?.due || '' }))),
    }],
    extra: { report, sites, filter, filters: HEALTH_FILTERS },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Search Performance Report (generic view)
registerTool('grow/report', async (ctx) => {
  if (!ctx.project) return noProject();
  if (!isOwner(ctx)) return denied();
  const report = await readAgencyReport({ workspaceId: ctx.workspace.id, projectId: ctx.project.id });
  if (!report) return { state: 'error', statusCode: 404, message: 'Business not found.', source: src() };
  const kw = report.keywords || {};
  const items = kw.items || [];
  return {
    state: 'ok', source: src(),
    verdict: { label: report.project?.name || 'Report', tone: 'muted', why: 'Generated ' + String(report.generated_at || '').slice(0, 10) + '. Print this page for the monthly action plan.' },
    kpis: [
      { label: 'Tracked keywords', value: kw.total ?? items.length }, { label: 'Measured', value: kw.measured ?? 0 },
      { label: 'Opportunities', value: kw.opportunities ?? 0 }, { label: 'Competitors watched', value: (report.competitors || []).length },
      { label: 'Planned actions', value: (report.actions || []).length },
    ],
    tables: [
      { title: 'Rankings', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'position', label: 'Position', kind: 'int' }, { key: 'previous', label: 'Previous', kind: 'int' }, { key: 'device', label: 'Device' }, { key: 'loc_name', label: 'Location' }, { key: 'run_date', label: 'Checked', kind: 'date' }], rows: items },
      { title: 'Competitor shifts', columns: [{ key: 'domain', label: 'Domain' }, { key: 'month', label: 'Month' }, { key: 'etv_change', label: 'Visit change', kind: 'int' }, { key: 'prior_month', label: 'Prior month' }], rows: report.competitors || [] },
      { title: 'Monthly action plan', columns: [{ key: 'title', label: 'Action' }, { key: 'why', label: 'Why' }, { key: 'label', label: 'Open' }], rows: report.actions || [] },
    ],
    computed: Object.entries(report.basis || {}).map(([k, v]) => `${k}: ${v}`).join('\n'),
    extra: { report },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Competitor Changes / market (generic view)
registerTool('grow/market', async (ctx) => {
  if (!ctx.project) return noProject();
  if (!isOwner(ctx)) return denied();
  const s = scopeOf(ctx);
  let flash = '';
  if (ctx.req.method === 'POST') {
    try { await saveMarketSchedule(s, bodyOf(ctx)); flash = 'Market schedule saved.'; }
    catch (e) { if (!e.crm) throw e; return crmErr(e); }
  }
  let data;
  try { data = await readMarketPage(ctx.workspace.id, ctx.project.id, ctx.req.query?.month || null); }
  catch (e) { if (!e.crm) throw e; return crmErr(e); }
  const pid = ctx.project.id;
  return {
    state: 'ok', flash: flash || undefined, source: src(),
    verdict: { label: data.pulse?.message || 'Market report', tone: data.enabled ? 'good' : 'muted' },
    kpis: [
      { label: 'Report month', value: data.report?.month || '—' }, { label: 'Competitors', value: (data.report?.rows || []).length },
      { label: 'Saved reports', value: (data.saved || []).length }, { label: 'Schedule', value: data.enabled ? 'On' : 'Off' },
    ],
    tabs: [{ key: 'preview', label: 'Preview', href: `/grow/market?project=${pid}` }, ...(data.saved || []).map((m) => ({ key: m, label: m, href: `/grow/market?project=${pid}&month=${m}` }))],
    tables: [{
      title: 'Monthly coverage comparison', note: 'Export this table (format=csv) for the same rows the ROS market CSV carries.',
      columns: [{ key: 'domain', label: 'Domain' }, { key: 'keywords', label: 'Keywords', kind: 'int' }, { key: 'topTenKeywords', label: 'Top-ten keywords', kind: 'int' }, { key: 'coveragePct', label: 'Coverage %' }, { key: 'deltaPct', label: 'Change (pts)' }, { key: 'gains', label: 'Gains', kind: 'int' }, { key: 'losses', label: 'Losses', kind: 'int' }, { key: 'etv', label: 'Estimated traffic', kind: 'int' }, { key: 'recommendation', label: 'Recommendation' }],
      rows: data.report?.rows || [],
    }],
    extra: { data },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Licenses & Permits
registerTool('grow/licenses', async (ctx) => {
  if (!ctx.project) return noProject();
  if (!isOwner(ctx)) return denied();
  const s = scopeOf(ctx);
  const tz = ctx.workspace.timezone;
  let flash = '';
  if (ctx.req.method === 'POST') {
    try { const r = await saveLicense(s, bodyOf(ctx), tz); flash = r?.added != null ? `Added ${r.added} record(s).` : 'License register saved.'; }
    catch (e) { if (!e.crm) throw e; return crmErr(e); }
  }
  const data = await licenseRegister(s, tz);
  const region = states.find((r) => r.code === ctx.req.query?.state) || null;
  if (ctx.req.query?.state && !region) return { state: 'error', statusCode: 400, message: 'Unknown state.', source: src() };
  const industry = Object.hasOwn(industries, ctx.req.query?.industry) ? ctx.req.query.industry : 'contractor';
  const phase = Object.hasOwn(phases, ctx.req.query?.phase) ? ctx.req.query.phase : 'operate';
  const city = typeof ctx.req.query?.city === 'string' ? ctx.req.query.city.slice(0, 100) : '';
  const preview = region ? planChecks(region, industry, phase, city.trim() || 'City or county') : [];
  return {
    state: 'ok', view: 'grow-licenses', flash: flash || undefined, source: src(),
    kpis: [
      { label: 'Open records', value: data.summary.total }, { label: 'Needs attention', value: data.summary.attention },
      { label: 'Due soon', value: data.summary.soon }, { label: 'No date', value: data.summary.undated }, { label: 'In research', value: data.summary.research },
    ],
    extra: { data, states, references, levels, statuses, types, cycles, industries, phases, industry, phase, city, region, preview, localLinks: researchLinks(region, city), selected: data.items.find((r) => String(r.id) === String(ctx.req.query?.edit || '') && !r.archived) || null, filter: ['archived', 'due', 'undated', 'open', 'recurring', 'filings', 'closed'].includes(ctx.req.query?.filter) ? ctx.req.query.filter : 'open', showNew: ctx.req.query?.new === '1' },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Hiring Forecast & Training
registerTool('grow/hiring', async (ctx) => {
  if (!ctx.project) return noProject();
  const blocked = await ownerApps(ctx, ['field', 'crm']);
  if (blocked) return blocked;
  const s = scopeOf(ctx);
  if (!s.canMoney || !s.canManageTeam) return denied();
  let flash = '';
  if (ctx.req.method === 'POST') {
    try { await saveHiring(s, bodyOf(ctx)); flash = 'Hiring plan saved.'; }
    catch (e) { if (!e.crm) throw e; return crmErr(e); }
  }
  const view = await readHiring(s, ctx.req.query || {});
  const { live, plan } = view;
  const editing = !plan || ctx.req.query?.edit === '1' || ctx.req.query?.new === '1';
  const values = prefill(ctx.req.query?.new === '1' ? null : plan?.forecast, live);
  const optionRows = plan ? Object.entries(plan.forecast?.options || {}).flatMap(([key, opt]) => (opt.rows || []).map((r) => ({ option: choices[key] || key, month: r.month, ending: usd(r.cash), lowest: usd(r.low), downside: usd(r.downsideCash) }))) : [];
  return {
    state: 'ok', view: 'grow-hiring', flash: flash || undefined, source: src(),
    kpis: [
      { label: 'Active workers', value: live?.active ?? '—' }, { label: 'Completed jobs (sample)', value: live?.completed ?? '—' },
      { label: 'Saved forecasts', value: (view.recent || []).length }, { label: 'Current plan', value: plan ? (plan.role_name || plan.forecast?.inputs?.role_name || 'Saved') : 'None' },
    ],
    extra: { view, values, sections, choices, editing, optionRows, requestId: globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : 'grow-' + Date.now(), reviewDate: live?.date ? afterDays(live.date, 60) : '' },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Fleet Readiness (generic view)
registerTool('grow/fleet', async (ctx) => {
  if (!ctx.project) return noProject();
  if (!isOwner(ctx)) return denied();
  const s = scopeOf(ctx);
  let flash = '';
  if (ctx.req.method === 'POST') {
    try { await changeFleet(s, bodyOf(ctx)); flash = 'Fleet records saved.'; }
    catch (e) { if (!e.crm) throw e; return crmErr(e); }
  }
  let view;
  try { view = await readFleet(s, ctx.req.query?.key || null, null); }
  catch (e) { if (!e.crm) throw e; return crmErr(e); }
  const items = view.items || [];
  return {
    state: items.length ? 'ok' : 'empty', message: items.length ? undefined : 'No vehicles or equipment yet. Add them in Field and they appear here.', flash: flash || undefined, source: src(),
    kpis: [
      { label: 'Units', value: items.length }, { label: 'Blocked', value: items.filter((i) => i.status === 'blocked').length },
      { label: 'Overdue', value: items.filter((i) => i.status === 'overdue').length }, { label: 'Due soon', value: items.filter((i) => i.status === 'due').length },
      { label: 'Ready', value: items.filter((i) => i.status === 'ready').length },
    ],
    tables: [
      { title: 'Fleet readiness', columns: [{ key: 'name', label: 'Unit' }, { key: 'source', label: 'Source' }, { key: 'status', label: 'Status', kind: 'chip' }, { key: 'nextDueOn', label: 'Next due', kind: 'date' }, { key: 'miles', label: 'Miles', kind: 'int' }, { key: 'alerts', label: 'Alerts' }], rows: items.map((i) => ({ ...i, alerts: (i.alerts || []).join('; ') })) },
      { title: 'Selected unit history', columns: [{ key: 'on', label: 'Date', kind: 'date' }, { key: 'action', label: 'Action' }, { key: 'title', label: 'Title' }, { key: 'miles', label: 'Miles', kind: 'int' }, { key: 'vendor', label: 'Vendor' }, { key: 'cost', label: 'Cost' }], rows: (view.history || []).map((h) => ({ ...h, cost: h.costCents == null ? '' : usd(h.costCents) })) },
    ],
    extra: { view },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Production Efficiency (generic view)
registerTool('grow/production', async (ctx) => {
  if (!ctx.project) return noProject();
  const blocked = await ownerApps(ctx, ['field', 'crm']);
  if (blocked) return blocked;
  const s = scopeOf(ctx);
  if (!s.canMoney || !s.canManageTeam) return denied();
  const { project, format, run, ...filters } = ctx.req.query || {};
  let report;
  try { report = await productionReview(s, filters); }
  catch (e) { if (!e.crm) throw e; return crmErr(e); }
  const sum = report.summary || {};
  const rows = report.rows || [];
  return {
    state: 'ok', source: src(),
    kpis: [
      { label: 'Active jobs', value: sum.active ?? rows.length }, { label: 'Completed', value: sum.completed ?? 0 },
      { label: 'Stalled', value: sum.stalled ?? rows.filter((r) => r.stalled).length }, { label: 'Late tasks', value: rows.reduce((n, r) => n + (Number(r.lateTasks) || 0), 0) },
      { label: 'Blockers', value: rows.reduce((n, r) => n + (Number(r.blockers) || 0), 0) },
    ],
    tables: [
      { title: 'Jobs', note: 'Crew pace, hours and output per job, with late tasks, blockers and stalled flags.', columns: [{ key: 'code', label: 'Job' }, { key: 'stage', label: 'Stage' }, { key: 'crew', label: 'Crew' }, { key: 'stageDays', label: 'Days in stage', kind: 'int' }, { key: 'minutes', label: 'Logged minutes', kind: 'int' }, { key: 'openTasks', label: 'Open tasks', kind: 'int' }, { key: 'lateTasks', label: 'Late tasks', kind: 'int' }, { key: 'blockers', label: 'Blockers', kind: 'int' }, { key: 'stalled', label: 'Stalled' }], rows: rows.map((r) => ({ ...r, stalled: r.stalled ? 'Yes' : '' })) },
      { title: 'Crews', columns: [{ key: 'label', label: 'Crew' }, { key: 'active', label: 'Active', kind: 'int' }, { key: 'completed', label: 'Completed', kind: 'int' }], rows: report.crews || [] },
      { title: 'Stages', columns: [{ key: 'label', label: 'Stage' }, { key: 'active', label: 'Active', kind: 'int' }, { key: 'stalled', label: 'Stalled', kind: 'int' }], rows: report.stages || [] },
    ],
    extra: { report },
  };
}, { cost: 'local' });

// ------------------------------------------------------------------ Fence Estimator
registerTool('grow/fence', async (ctx) => {
  if (!ctx.project) return noProject();
  const blocked = await ownerApps(ctx, ['field']);
  if (blocked) return blocked;
  const s = scopeOf(ctx);
  if (!s.canMoney || !s.canManageTeam) return denied();
  const base = { view: 'grow-fence', source: src() };
  const defaults = { count: '1', unit: 'ft', panelWidth: '8', wastePct: '10' };
  const action = actionOf(ctx);
  if (!action) return { state: 'ok', ...base, extra: { fields: defaults, result: null, maxRuns, priceNames, formatCents, sketches: [] } };
  const fields = bodyOf(ctx);
  // Row add/remove mirrors the ROS resize behaviour, on the shared runCount.
  if (action === 'add' || /^remove_\d{1,2}$/.test(action)) {
    try {
      const count = runCount(fields);
      const runFields = ['label', 'length', 'gateWidth', 'gateOffset', 'joinPrevious'];
      if (action === 'add') {
        if (count >= maxRuns) throw new RangeError('A plan can have at most ' + maxRuns + ' runs.');
        fields.count = String(count + 1);
        for (const k of runFields) delete fields[k + '_' + count];
      } else {
        const index = Number(action.slice(7));
        if (count < 2 || index >= count) throw new RangeError('Choose another run to remove.');
        for (let i = index; i < count - 1; i++) for (const k of runFields) fields[k + '_' + i] = fields[k + '_' + (i + 1)];
        delete fields['joinPrevious_' + index];
        fields.count = String(count - 1);
      }
      return { state: 'ok', ...base, extra: { fields, result: null, maxRuns, priceNames, formatCents, sketches: [] } };
    } catch (e) { if (e instanceof RangeError) return { state: 'error', message: e.message, source: src() }; throw e; }
  }
  if (!['preview', 'csv', 'save'].includes(action)) return { state: 'error', message: 'Invalid fence form.', source: src() };
  if (Object.values(fields).some((v) => typeof v !== 'string' || v.length > 200)) return { state: 'error', message: 'Invalid fence form.', source: src() };
  try {
    const result = readFenceForm(fields);
    if (action === 'csv' || action === 'save') {
      // The tool page cannot set download headers; the plan table below is the
      // export surface — ?format=csv&table=0 returns exactly fenceCsv's rows.
      return { state: 'ok', ...base, flash: action === 'csv' ? 'Use the table export (format=csv) on this page to download the materials CSV — same rows as the ROS fence CSV.' : 'Plan computed. Use the table export (format=csv) for the materials file.', extra: { fields, result, maxRuns, priceNames, formatCents, sketches: fenceSketch(result), csvText: fenceCsv(result) }, tables: fenceTables(result) };
    }
    return { state: 'ok', ...base, extra: { fields, result, maxRuns, priceNames, formatCents, sketches: fenceSketch(result) }, tables: fenceTables(result) };
  } catch (e) {
    if (e instanceof RangeError) return { state: 'ok', ...base, flash: e.message, extra: { fields, result: null, maxRuns, priceNames, formatCents, sketches: [] } };
    throw e;
  }
}, { cost: 'local' });

function fenceTables(result) {
  const t = result.totals;
  return [{
    title: 'Materials', note: 'Same columns as the ROS fence materials CSV (fenceCsv).',
    columns: [{ key: 'item', label: 'Item' }, { key: 'qty', label: 'Quantity' }, { key: 'unit', label: 'Unit' }],
    rows: [
      { item: 'Panels to order', qty: t.orderPanels, unit: result.plan.unit }, { item: 'Panels used', qty: t.panels, unit: result.plan.unit },
      { item: 'Spare panels', qty: t.sparePanels, unit: result.plan.unit }, { item: 'Posts', qty: t.posts, unit: result.plan.unit },
      { item: 'Gates', qty: t.gates, unit: result.plan.unit }, { item: 'Fence length', qty: t.fenceLength, unit: result.plan.unit },
      { item: 'Gross length', qty: t.grossLength, unit: result.plan.unit }, { item: 'Gate length', qty: t.gateLength, unit: result.plan.unit },
      ...(result.costs ? [{ item: 'Total cost', qty: formatCents(result.costs.totalCents), unit: 'USD' }] : []),
    ],
  }];
}

// ------------------------------------------------------------------ Learn
registerTool('grow/learn', async (ctx) => {
  if (!ctx.project) return noProject();
  const auth = ctx.req.auth || {};
  if (auth.kind !== 'session' || auth.internal || auth.support || auth.impersonator) {
    return { state: 'error', statusCode: 403, message: 'Sign in as the learner.', source: src() };
  }
  const s = scopeOf(ctx);
  const owner = isOwner(ctx) && s.canManageTeam;
  let flash = '';
  if (ctx.req.method === 'POST') {
    const body = bodyOf(ctx);
    try {
      if (ctx.req.query?.tab === 'challenges' || body.game !== undefined) {
        const command = { game: ctx.req.query?.game ?? body.game, action: body.action, revision: typeof body.revision === 'string' && /^\d{1,10}$/.test(body.revision) ? Number(body.revision) : NaN, confirm: body.confirm === 'yes' };
        if (body.workshop !== undefined) command.workshop = body.workshop === 'yes';
        if (body.replace !== undefined) command.replace = body.replace === 'yes';
        if (body.choice !== undefined) command.choice = body.choice;
        await challengeWrite({ ...s, learnPath: '/grow/learn', canWrite: can(auth, 'write') }, command);
        flash = 'Challenge saved.';
      } else {
        const course = courseFor(ctx.req.query?.track || body.track);
        await record(s, course, body, owner);
        flash = 'Progress saved.';
      }
    } catch (e) { if (!e.crm) throw e; return crmErr(e); }
  }
  const tab = ['games', 'team', 'print', 'path', 'challenges'].includes(ctx.req.query?.tab) ? ctx.req.query.tab : (ctx.req.query?.track ? 'play' : 'games');
  const progress = await personal(s);
  let course = null, mine = null;
  if (ctx.req.query?.track) { try { course = courseFor(ctx.req.query.track); } catch { course = null; } }
  if (course) mine = progress.find((p) => p.track === course.id) || null;
  const team = tab === 'team' && owner ? await cohort(s) : [];
  const route = career(progress, ctx.req.query?.path);
  const quick = tab === 'challenges' ? await challengeRead({ ...s, learnPath: '/grow/learn', canWrite: can(auth, 'write') }, ctx.req.query?.game === undefined ? {} : { game: ctx.req.query.game }) : null;
  const shelf = tab === 'games' ? await gameShelf(s, '') : null;
  return {
    state: 'ok', view: 'grow-learn', flash: flash || undefined, source: src(),
    kpis: [
      { label: 'Tracks', value: courses.length }, { label: 'Completed tracks', value: progress.filter((p) => p.complete).length },
      { label: 'Sessions played', value: progress.reduce((n, p) => n + (p.sessions || 0), 0) },
    ],
    extra: { courses, course, lessons, progress, mine, team, tab, quick, comingSoon: tab === 'games' ? comingSoon : [], shelf, owner, titles: topics, paths, route, exercises: course ? assignments(course.id, route.id) : [], today: new Date().toISOString().slice(0, 10) },
  };
}, { cost: 'local' });
