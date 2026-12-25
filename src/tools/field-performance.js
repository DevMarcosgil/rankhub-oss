// src/tools/field-performance.js — BQ-05 (r12 track 3, 2026-10-06): /field/performance, the sales performance page.
// Read-only and $0 (own tables). Needs jobs.view and money.view: every figure on it is money or follows from money.
// The numbers come from src/field/performance.js (Job Profit rows + one SQL read); the page is the standard tool view
// (KPIs, two charts, tables inside the table-scroll wrapper, so it fits a 390 px phone), and every table exports as
// CSV through the shared formula guard (?format=csv&table=<n>).
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as perf from '../field/performance.js';
import { money } from '../field/store.js';
import * as rules from '../field/performance-rules.js';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Jobs and their numbers belong to a project (one per brand or business).' };
const usd = c => (c == null ? '—' : money(c));
const dollars = c => (c == null ? null : Math.round(Number(c)) / 100);
const pctText = v => (v == null ? '—' : `${v}%`);

export const TABLES = ['Monthly trend', 'Lead sources', 'Team leaderboard', 'Lost jobs', 'Lost reasons'];

registerTool('field/performance', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Performance');
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'Performance');
  const d = await perf.performanceData(s, { months: ctx.req.query.months, range: ctx.req.query.range });
  const t = d.totals;
  const pid = s.projectId;
  const jobLink = r => `/field/job?project=${pid}&job=${r.id}`;
  const base = {
    state: 'ok',
    kpis: [
      { label: 'Won value', value: usd(t.won_cents), sub: `${t.won} jobs won` },
      { label: 'Close rate', value: pctText(t.close_rate_pct), sub: `${t.won} won, ${t.lost} lost` },
      { label: 'Open', value: t.open, sub: 'quotes' },
      { label: `Won, last ${d.months} months`, value: usd(t.trend_won_cents) },
    ],
    charts: [
      { id: 'perf-revenue', type: 'line', title: 'Revenue won by month (contract value after signed change orders)', labels: d.trend.map(x => x.month), datasets: [{ label: 'Revenue won ($)', data: d.trend.map(x => dollars(x.revenue_cents)) }] },
      { id: 'perf-jobs', type: 'bar', title: 'Jobs won and leads by month', labels: d.trend.map(x => x.month), datasets: [{ label: 'Jobs won', data: d.trend.map(x => x.jobs_won) }, { label: 'Leads', data: d.trend.map(x => x.leads) }] },
    ],
    tables: [
      { title: TABLES[0], rowActions: false, columns: [{ key: 'month', label: 'Month' }, { key: 'leads', label: 'Leads', align: 'right', kind: 'int' }, { key: 'jobs_won', label: 'Jobs won', align: 'right', kind: 'int' }, { key: 'revenue_usd', label: 'Revenue won ($)', align: 'right' }, { key: 'revenue_cents', label: 'Revenue won (cents)', align: 'right', hidden: true }],
        rows: d.trend.map(x => ({ ...x, revenue_usd: usd(x.revenue_cents) })) },
      { title: TABLES[1], rowActions: false, columns: [{ key: 'lead_source', label: 'Lead source' }, { key: 'leads', label: 'Leads', align: 'right', kind: 'int' }, { key: 'won', label: 'Won', align: 'right', kind: 'int' }, { key: 'lost', label: 'Lost', align: 'right', kind: 'int' }, { key: 'open', label: 'Open', align: 'right', kind: 'int' }, { key: 'close_rate_pct', label: 'Close rate %', align: 'right', kind: 'pct' }, { key: 'won_usd', label: 'Won value ($)', align: 'right' }, { key: 'won_cents', label: 'Won value (cents)', align: 'right', hidden: true }],
        rows: d.sources.map(x => ({ ...x, won_usd: usd(x.won_cents) })) },
      { title: TABLES[2], rowActions: false, note: d.commissions_own_only ? 'Commission shows only your own; other reps\' commissions need money.edit.' : undefined,
        columns: [{ key: 'rank', label: '#', align: 'right', kind: 'int' }, { key: 'sales_rep', label: 'Sales rep' }, { key: 'won', label: 'Won', align: 'right', kind: 'int' }, { key: 'won_usd', label: 'Won value ($)', align: 'right' }, { key: 'won_cents', label: 'Won value (cents)', align: 'right', hidden: true }, { key: 'avg_usd', label: 'Average job ($)', align: 'right' }, { key: 'close_rate_pct', label: 'Close rate %', align: 'right', kind: 'pct' }, { key: 'commission_usd', label: 'Commission ($)', align: 'right' }, { key: 'commission_cents', label: 'Commission (cents)', align: 'right', hidden: true }],
        rows: d.leaderboard.map(x => ({ ...x, won_usd: usd(x.won_cents), avg_usd: usd(x.avg_won_cents), commission_usd: x.commission_cents == null ? null : usd(x.commission_cents) })) },
      { title: TABLES[3], rowActions: false, columns: [{ key: 'job_code', label: 'Job ID', link: 'href' }, { key: 'customer_name', label: 'Customer' }, { key: 'lead_source', label: 'Lead source' }, { key: 'sales_rep', label: 'Sales rep' }, { key: 'lost_reason', label: 'Lost reason' }, { key: 'price_usd', label: 'Price ($)', align: 'right' }, { key: 'price_cents', label: 'Price (cents)', align: 'right', hidden: true }, { key: 'received_on', label: 'Received', kind: 'date' }],
        rows: d.lost.map(x => ({ ...x, href: jobLink(x), price_usd: usd(x.price_cents) })) },
      { title: TABLES[4], rowActions: false, columns: [{ key: 'lost_reason', label: 'Lost reason' }, { key: 'jobs', label: 'Jobs', align: 'right', kind: 'int' }, { key: 'share_pct', label: 'Share %', align: 'right', kind: 'pct' }, { key: 'price_usd', label: 'Price ($)', align: 'right' }, { key: 'price_cents', label: 'Price (cents)', align: 'right', hidden: true }],
        rows: d.reasons.map(x => ({ ...x, price_usd: usd(x.price_cents) })) },
    ],
    source: { name: 'RankHub jobs, proposals, CRM deals and commissions (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { ...d, note: 'Won = past the quote stages and not Canceled; won date = the Contract Date, else the Sales Date, else the first signed proposal, else the date received. Lost reasons come from the CRM deal the job was created from. Value = the Job Profit contract value (price plus signed change orders).' },
  };
  return withTabs(ctx, base, d, usd, dollars, pctText);
}, { cost: 'local' });

export const TAB_KEYS = ['overview', 'workflow', 'pipeline', 'lost'];
const col = (key, label, extra = {}) => ({ key, label, ...extra });
export const SORTS = ['won_cents', 'won', 'close_rate_pct', 'qualified_close_rate_pct', 'avg_won_cents'];

// Lane F: range presets, the Overview / Workflow / Pipeline / Lost jobs tabs, formula notes, sortable leaderboard.
export function withTabs(ctx, base, d, usd, dollars, pctText) {
  const q = ctx.req.query; const pid = ctx.project.id;
  const tab = TAB_KEYS.includes(q.tab) ? q.tab : 'overview';
  const p = d.period; const f = d.formulas;
  const href = (over = {}) => `/field/performance?${new URLSearchParams({ project: String(pid), tab, range: p.range.key, ...(q.months ? { months: String(q.months) } : {}), ...over })}`;
  const tabs = [['overview', 'Overview'], ['workflow', 'Workflow'], ['pipeline', 'Pipeline'], ['lost', 'Lost jobs']].map(([key, label]) => ({ key, label, href: href({ tab: key }) }));
  const rangeNote = `${p.range.label}: ${p.range.from} to ${p.range.to}.`;
  const rangeLinks = p.ranges.map(r => ({ label: r.label, href: href({ range: r.key }), active: r.key === p.range.key }));
  const out = { ...base, head: { title: 'Performance', tabs: tabs.map(t => ({ ...t, active: t.key === tab })), actions: [] }, actions: p.ranges.map(r => ({ label: r.key === p.range.key ? `${r.label} (selected)` : r.label, href: href({ range: r.key }) })), extra: { ...base.extra, tab, range: p.range, ranges: rangeLinks, formulas: f } };
  if (tab === 'overview') {
    const sortKey = SORTS.includes(q.sort) ? q.sort : 'won_cents';
    const dir = q.dir === 'asc' ? 'asc' : 'desc';
    const board = rules.sortRows(d.period_team, sortKey, dir).map((x, i) => ({ ...x, rank: i + 1, won_usd: usd(x.won_cents), avg_usd: usd(x.avg_won_cents) }));
    out.kpis = [
      { label: 'Value of won jobs', value: usd(p.won_cents), sub: `${p.won} won. ${rangeNote}` },
      { label: 'Average job size', value: usd(p.avg_won_cents), sub: f.avg_job },
      { label: 'Value of lost jobs', value: usd(p.lost_cents), sub: `${p.lost} lost` },
      { label: 'Days to complete', value: p.completion.avg_days == null ? '—' : `${p.completion.avg_days} days`, sub: `${f.days_to_complete} (${p.completion.jobs} jobs)` },
      ...(p.speed_to_lead ? [{ label: 'Speed to lead', value: p.speed_to_lead.avg_hours == null ? '—' : `${p.speed_to_lead.avg_hours} hours`, sub: `${f.speed_to_lead} (${p.speed_to_lead.jobs} leads moved, ${p.speed_to_lead.waiting} leads waiting)` }] : []),
      ...base.kpis,
    ];
    out.charts = [{ id: 'perf-weekly', type: 'bar', title: `Value of won jobs by week. ${rangeNote}`, labels: p.weekly.map(w => w.label), datasets: [{ label: 'Won value ($)', data: p.weekly.map(w => dollars(w.cents)) }] }, ...base.charts];
    out.tables = [...base.tables, { title: 'Team leaderboard by range', rowActions: false, note: `Sorted by ${sortKey} ${dir}. ${f.close_rate} ${f.qualified_close_rate} ${f.qualified}`,
      columns: [col('rank', '#', { align: 'right', kind: 'int' }), col('sales_rep', 'Sales rep'), col('won_usd', 'Value of won jobs', { align: 'right' }), col('won', 'Jobs won', { align: 'right', kind: 'int' }), col('close_rate_pct', 'Close rate %', { align: 'right', kind: 'pct' }), col('qualified_close_rate_pct', 'Qualified close rate %', { align: 'right', kind: 'pct' }), col('avg_usd', 'Average job size', { align: 'right' })],
      rows: board }];
    out.extra.sorts = SORTS.map(k => ({ key: k, asc: href({ sort: k, dir: 'asc' }), desc: href({ sort: k, dir: 'desc' }) }));
  } else if (tab === 'workflow') {
    const w = p.workflow;
    out.kpis = [
      { label: 'New leads', value: w.leads, sub: rangeNote },
      { label: 'Lead to qualified', value: pctText(w.qualified_rate_pct), sub: f.qualified_rate },
      { label: 'Qualified close rate', value: pctText(w.qualified_close_rate_pct), sub: f.qualified_close_rate },
      { label: 'Close rate', value: pctText(w.close_rate_pct), sub: f.close_rate },
      { label: 'Won', value: `${p.won} jobs`, sub: usd(p.won_cents) },
      { label: 'Lost', value: `${p.lost} jobs`, sub: usd(p.lost_cents) },
    ];
    out.charts = [
      { id: 'perf-source-share', type: 'bar', title: 'Share of leads by source (%)', labels: d.lead_shares.map(x => x.lead_source), datasets: [{ label: 'Share of leads %', data: d.lead_shares.map(x => x.share_pct) }] },
      { id: 'perf-reason-value', type: 'bar', title: 'Value of lost jobs by reason ($)', labels: d.period_reasons.map(x => x.lost_reason), datasets: [{ label: 'Lost value ($)', data: d.period_reasons.map(x => dollars(x.price_cents)) }] },
      { id: 'perf-reason-count', type: 'bar', title: 'Lost jobs by reason (count)', labels: d.period_reasons.map(x => x.lost_reason), datasets: [{ label: 'Lost jobs', data: d.period_reasons.map(x => x.jobs) }] },
    ];
    out.tables = [{ title: 'Lead performance', rowActions: false, note: `${f.qualified} ${f.qualified_close_rate}`,
      columns: [col('lead_source', 'Lead source'), col('leads', 'New leads', { align: 'right', kind: 'int' }), col('qualified', 'Qualified', { align: 'right', kind: 'int' }), col('won', 'Jobs won', { align: 'right', kind: 'int' }), col('qualified_rate_pct', 'Lead to qualified %', { align: 'right', kind: 'pct' }), col('qualified_close_rate_pct', 'Qualified close rate %', { align: 'right', kind: 'pct' }), col('won_usd', 'Value of won jobs', { align: 'right' }), col('avg_usd', 'Average job size', { align: 'right' })],
      rows: d.period_sources.map(x => ({ ...x, won_usd: usd(x.won_cents), avg_usd: usd(x.avg_won_cents) })) },
    { title: 'Lost jobs by reason', rowActions: false, note: 'The standard reasons always show, with zero where none applies.',
      columns: [col('lost_reason', 'Reason'), col('jobs', 'Jobs', { align: 'right', kind: 'int' }), col('share_pct', 'Share %', { align: 'right', kind: 'pct' }), col('price_usd', 'Value', { align: 'right' })],
      rows: d.period_reasons.map(x => ({ ...x, price_usd: usd(x.price_cents) })) }];
  } else if (tab === 'pipeline') {
    const pl = d.pipeline; const funnel = q.chart === 'funnel';
    out.kpis = [{ label: 'Active jobs', value: pl.total_jobs, sub: 'Every job not Paid or Canceled' }, { label: 'Pipeline value', value: usd(pl.total_value_cents), sub: f.pipeline_value }];
    out.charts = [{ id: funnel ? 'perf-pipeline-funnel' : 'perf-pipeline', type: 'bar', horizontal: funnel, title: funnel ? 'Funnel: active jobs by status' : 'Active jobs and value by status', labels: pl.stages.map(x => x.stage),
      datasets: funnel ? [{ label: 'Jobs', data: pl.stages.map(x => x.jobs) }] : [{ label: 'Jobs', data: pl.stages.map(x => x.jobs) }, { label: 'Value ($)', data: pl.stages.map(x => dollars(x.value_cents)) }] }];
    out.tables = [{ title: 'Pipeline by status', rowActions: false, columns: [col('stage', 'Status'), col('jobs', 'Active jobs', { align: 'right', kind: 'int' }), col('value_usd', 'Value', { align: 'right' })], rows: pl.stages.map(x => ({ ...x, value_usd: usd(x.value_cents) })) }];
    out.actions = [...out.actions, { label: funnel ? 'Show bars' : 'Show funnel', href: href({ chart: funnel ? 'bar' : 'funnel' }) }];
  } else {
    out.kpis = [{ label: 'Lost jobs', value: p.lost, sub: rangeNote }, { label: 'Value of lost jobs', value: usd(p.lost_cents), sub: f.lost_date }];
    out.charts = [];
    out.tables = [base.tables[3], base.tables[4]];
  }
  out.computed = Object.values(f).join('\n');
  out.source = { ...base.source, name: `${base.source.name}. Qualified means a bid was submitted.` };
  return out;
}
