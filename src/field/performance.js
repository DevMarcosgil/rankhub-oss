// src/field/performance.js — BQ-05 (r12 track 3, 2026-10-06): the sales performance page (/field/performance).
// Read-only, $0, own tables. Every number starts from the same rows Job Profit uses (store.jobProfit), so a won value
// here is the Job Profit contract value of that job: the price (picked bid, else Repair Price, else A/R billed) plus
// signed change orders (the BUG-019 rule). The few job facts Job Profit does not carry (lead source, sales rep, when
// the job was won, the lost reason of its CRM deal) are read here with one SQL query over the same visible jobs.
//
// Who sees what (#83):
// - jobs.view and money.view are both required (the tool handler refuses otherwise; every figure here is money).
// - An assigned-only login (Crew and the like) sees only its assigned jobs: jobProfit and the query below both apply
//   jobFilterSql, so trends, lead sources, the leaderboard and lost jobs count those jobs only.
// - Commissions follow the r11 BUG-014 rule through listCommissions: a login without money.edit or admin sees only the
//   commissions of its own worker; every other rep's commission cell is null (never 0), and own_only says so.
//
// Definitions:
// - won = a job past the quote stages and not Canceled (Job Profit's "sold"); lost = Canceled; open = Needs Bid or
//   Bid Submitted.
// - won date = the job's Contract Date, else its Sales Date, else the first signed proposal, else the date received,
//   else the day the job was created.
// - lead = every job (open, won or lost) with that lead source; close rate = won / (won + lost), null when neither.
import { q } from '../db.js';
import * as store from './store.js';
import { jobFilterSql } from './job-access.js';
import { listCommissions } from './budget-commissions.js';
import * as rules from './performance-rules.js';
import { slugOf } from './boards.js';
// The job types of the boards src/pm/seeds.js PM_BOARDS makes (not imported: seeds.js pulls in store and pm/requests).
export const PM_BOARD_TYPES = ['Maintenance', 'Turn'];

export const MONTHS_DEFAULT = 12;
export const MONTHS_MAX = 36;
export const NO_SOURCE = '(no lead source)';
export const NO_REP = '(no sales rep)';
export const NO_REASON = '(no reason recorded)';

const ymd = d => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const monthOf = d => (d ? String(d).slice(0, 7) : null);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
// The last n calendar months ending with the month of `now`, oldest first, as YYYY-MM.
export function monthKeys(now, n) {
  const y = now.getUTCFullYear(); const m = now.getUTCMonth();
  return Array.from({ length: n }, (_, i) => { const d = new Date(Date.UTC(y, m - (n - 1 - i), 1)); return d.toISOString().slice(0, 7); });
}

export async function performanceData(scope, { months = MONTHS_DEFAULT, now = new Date(), range = rules.DEFAULT_RANGE } = {}) {
  const n = Math.min(MONTHS_MAX, Math.max(1, Number.parseInt(months, 10) || MONTHS_DEFAULT));
  const profit = await store.jobProfit(scope, {});
  const only = await jobFilterSql(scope, 'j.id');
  // Speed to lead: the job's first status line at or after its created_at (a line merged in from an older job is
  // earlier and ignored). Both columns are DATETIME(3) stamped with the statement's NOW(3), so a line written after the
  // INSERT in the same transaction has the same or a later stamp and still counts. Its said gives the starting status.
  const firstMove = col => `(SELECT fl.${col} FROM field_log fl WHERE fl.job_id=j.id AND fl.workspace_id=j.workspace_id AND fl.project_id=j.project_id AND fl.kind='status' AND fl.created_at >= j.created_at ORDER BY fl.created_at, fl.id LIMIT 1)`;
  const facts = await q(`SELECT j.id, j.lead_source, j.sales_rep, j.date_received, j.date_completed, j.date_contract, j.date_sales, j.created_at, j.workflow_id, j.property_id, wf.job_type AS workflow_type, lr.name AS lost_reason,
      (SELECT MIN(fp.signed_at) FROM field_proposals fp WHERE fp.job_id=j.id AND fp.workspace_id=j.workspace_id AND fp.signed_at IS NOT NULL AND fp.deleted_at IS NULL) AS signed_at,
      ${firstMove('created_at')} AS first_move_at, ${firstMove('said')} AS first_move_said
    FROM field_jobs j
    LEFT JOIN field_workflows wf ON wf.id=j.workflow_id AND wf.workspace_id=j.workspace_id
    LEFT JOIN crm_opportunities o ON o.id=j.opportunity_id AND o.workspace_id=j.workspace_id
    LEFT JOIN crm_lost_reasons lr ON lr.id=o.lost_reason_id AND lr.workspace_id=j.workspace_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL${only.sql}`,
  [scope.workspaceId, scope.projectId, ...only.args]);
  const byId = new Map(facts.map(f => [Number(f.id), f]));
  // The kind of each status label, per workflow and (for a job with no workflow, or a label its workflow no longer has)
  // across the project. Rows read later win: a live status over an archived one, then the default workflow.
  const kinds = await q(`SELECT s.id, s.workflow_id, s.label, s.\`key\` AS status_key, s.kind FROM field_statuses s JOIN field_workflows w ON w.id=s.workflow_id AND w.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? ORDER BY (s.archived_at IS NULL AND w.archived_at IS NULL), w.is_default, s.id`, [scope.workspaceId, scope.projectId]);
  const kindIn = new Map(kinds.map(k => [`${k.workflow_id}|${k.label}`, k.kind]));
  const kindAny = new Map(kinds.map(k => [k.label, k.kind]));
  // A custom status renamed after the line was written: the old label has no row, but the status keeps the key made
  // from the label it was created with (boards.addStatus slugOf; updateStatus never changes it), so look that up next.
  const keyIn = new Map(kinds.map(k => [`${k.workflow_id}|${k.status_key}`, k.kind]));
  const keyAny = new Map(kinds.map(k => [k.status_key, k.kind]));
  // Every rename is logged (boards.updateStatus: crm_activity 'field.status.updated', entity = status id, 'Old → New'),
  // so a label a status had in between (renamed twice) still finds its status.
  const byStatus = new Map(kinds.map(k => [Number(k.id), k]));
  const renames = await q("SELECT entity_id, detail FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='field.status.updated' ORDER BY id", [scope.workspaceId, scope.projectId]);
  const oldIn = new Map(); const oldAny = new Map();
  for (const r of renames) {
    const m = /^(.*?) → /.exec(String(r.detail || '')); const k = byStatus.get(Number(r.entity_id));
    if (!m || !k) continue;
    oldIn.set(`${k.workflow_id}|${m[1]}`, k.kind); oldAny.set(m[1], k.kind);
  }
  const startKind = (workflowId, start) => {
    if (!start) return undefined;
    const key = slugOf(start);
    return kindIn.get(`${workflowId}|${start}`) ?? oldIn.get(`${workflowId}|${start}`) ?? keyIn.get(`${workflowId}|${key}`)
      ?? kindAny.get(start) ?? oldAny.get(start) ?? keyAny.get(key);
  };
  const startedAsLead = (f, status) => {
    const start = rules.startStatus(f.first_move_said, status);
    return rules.isLeadStatus(start, startKind(f.workflow_id, start), store.QUOTE_STATUSES);
  };
  // Property work is not a sales lead: a job on a property (only src/pm sets property_id: inspections, listing prep,
  // transactions, 'Start a job'), or a job on the Maintenance and Turn boards src/pm/seeds.js makes (kind open for New,
  // Triaged, Notice). A roofer's own board for type Inspection still counts.
  const onPropertyBoard = f => f.property_id != null || PM_BOARD_TYPES.includes(String(f.workflow_type ?? ''));
  const jobs = profit.rows.filter(r => byId.has(Number(r.id))).map(r => {
    const f = byId.get(Number(r.id));
    const lost = store.DEAD_STATUSES.includes(r.status);
    const won = !lost && !store.QUOTE_STATUSES.includes(r.status);
    const wonOn = won ? ymd(f.date_contract) || ymd(f.date_sales) || ymd(f.signed_at) || ymd(f.date_received) || ymd(f.created_at) : null;
    return {
      id: Number(r.id), job_code: r.job_code, customer_name: r.customer_name, status: r.status, won, lost,
      lead_source: String(f.lead_source || '').trim() || NO_SOURCE, sales_rep: String(f.sales_rep || '').trim() || NO_REP,
      contract_cents: r.contract_cents, price_cents: r.price_cents, won_on: wonOn,
      received_on: ymd(f.date_received) || ymd(f.created_at), completed_on: ymd(f.date_completed), created_at: f.created_at, first_move_at: f.first_move_at, lead: !onPropertyBoard(f) && startedAsLead(f, r.status), lost_reason: lost ? (f.lost_reason || NO_REASON) : null,
    };
  });
  const value = list => list.reduce((a, j) => a + Number(j.contract_cents || 0), 0);

  // Monthly trend: revenue (won contract value) and jobs won, by the month the job was won; leads by month received.
  const keys = monthKeys(now, n);
  const trend = keys.map(k => {
    const w = jobs.filter(j => j.won && monthOf(j.won_on) === k);
    return { month: k, jobs_won: w.length, revenue_cents: value(w), leads: jobs.filter(j => monthOf(j.received_on) === k).length };
  });

  // Lead sources.
  const group = (key) => {
    const m = new Map();
    for (const j of jobs) { const g = m.get(j[key]) || []; g.push(j); m.set(j[key], g); }
    return m;
  };
  const sources = [...group('lead_source')].map(([name, list]) => {
    const won = list.filter(j => j.won); const lost = list.filter(j => j.lost);
    return { lead_source: name, leads: list.length, won: won.length, lost: lost.length, open: list.length - won.length - lost.length, close_rate_pct: pct(won.length, won.length + lost.length), won_cents: value(won) };
  }).sort((a, b) => b.won_cents - a.won_cents || b.leads - a.leads || a.lead_source.localeCompare(b.lead_source, 'en'));

  // Team leaderboard by sales rep. Commission: only rows this login may see (BUG-014), grouped by rep name.
  const com = await listCommissions(scope, {});
  const comByRep = new Map();
  for (const c of com.rows) { const k = String(c.rep || '').trim() || NO_REP; comByRep.set(k, (comByRep.get(k) || 0) + Number(c.computed_cents || 0)); }
  const leaderboard = [...group('sales_rep')].map(([name, list]) => {
    const won = list.filter(j => j.won); const lost = list.filter(j => j.lost);
    return { sales_rep: name, jobs: list.length, won: won.length, won_cents: value(won), close_rate_pct: pct(won.length, won.length + lost.length), avg_won_cents: won.length ? Math.round(value(won) / won.length) : null, commission_cents: comByRep.has(name) ? comByRep.get(name) : null };
  }).sort((a, b) => b.won_cents - a.won_cents || b.won - a.won || a.sales_rep.localeCompare(b.sales_rep, 'en'));
  leaderboard.forEach((r, i) => { r.rank = i + 1; });

  // Lost jobs and their reasons (the lost reason of the CRM deal the job came from).
  const lostJobs = jobs.filter(j => j.lost).sort((a, b) => String(b.received_on || '').localeCompare(String(a.received_on || '')) || b.id - a.id)
    .map(j => ({ id: j.id, job_code: j.job_code, customer_name: j.customer_name, lead_source: j.lead_source, sales_rep: j.sales_rep, lost_reason: j.lost_reason, price_cents: j.price_cents, received_on: j.received_on }));
  const reasons = [...new Map(lostJobs.map(j => [j.lost_reason, lostJobs.filter(x => x.lost_reason === j.lost_reason)]))]
    .map(([reason, list]) => ({ lost_reason: reason, jobs: list.length, share_pct: pct(list.length, lostJobs.length), price_cents: list.reduce((a, j) => a + Number(j.price_cents || 0), 0) }))
    .sort((a, b) => b.jobs - a.jobs || a.lost_reason.localeCompare(b.lost_reason, 'en'));

  const won = jobs.filter(j => j.won); const lost = jobs.filter(j => j.lost);

  // Lane F: the date-range view (RX-w2-01/03/04/05/08/09/10/12/13/14). Won jobs count on their won date; every other
  // job counts on the day it was received (a lost job keeps no lost date, so received is the honest day).
  const rg = rules.resolveRange(range, now);
  const wonIn = won.filter(j => rules.inRange(j.won_on, rg));
  const lostIn = lost.filter(j => rules.inRange(j.received_on, rg));
  const leadsIn = jobs.filter(j => rules.inRange(j.received_on, rg) || rules.inRange(j.won_on, rg));
  const period = {
    range: rg, ranges: rules.RANGE_PRESETS,
    weekly: rules.weekBuckets(rg, wonIn.map(j => ({ on: j.won_on, cents: j.contract_cents }))),
    won: wonIn.length, won_cents: value(wonIn), avg_won_cents: wonIn.length ? Math.round(value(wonIn) / wonIn.length) : null,
    lost: lostIn.length, lost_cents: value(lostIn),
    completion: rules.daysToComplete(jobs.filter(j => j.completed_on && rules.inRange(j.completed_on, rg))),
    speed_to_lead: rules.speedToLead(jobs.filter(j => rules.inRange(ymd(j.created_at), rg))), // Roofr L5 (RX-w2-07)
    workflow: rules.workflowRatios(leadsIn),
  };
  const leadSources = [...group('lead_source')].map(([name, list]) => {
    const inList = list.filter(j => leadsIn.includes(j)); const r = rules.workflowRatios(inList);
    const w = inList.filter(j => j.won);
    return { lead_source: name, leads: r.leads, qualified: r.qualified, won: r.won, qualified_rate_pct: r.qualified_rate_pct, qualified_close_rate_pct: r.qualified_close_rate_pct, won_cents: value(w), avg_won_cents: w.length ? Math.round(value(w) / w.length) : null };
  }).filter(r => r.leads > 0).sort((a, b) => b.leads - a.leads || a.lead_source.localeCompare(b.lead_source, 'en'));
  const team = [...group('sales_rep')].map(([name, list]) => {
    const inList = list.filter(j => leadsIn.includes(j)); const r = rules.workflowRatios(inList);
    const w = inList.filter(j => j.won);
    return { sales_rep: name, won: r.won, won_cents: value(w), close_rate_pct: r.close_rate_pct, qualified_close_rate_pct: r.qualified_close_rate_pct, avg_won_cents: w.length ? Math.round(value(w) / w.length) : null };
  }).filter(r => r.won || r.close_rate_pct != null);
  const lostRows = lostIn.map(j => ({ price_cents: j.price_cents, lost_reason: j.lost_reason }));
  const pipeline = rules.pipelineStages(jobs, store.STATUSES);
  return {
    period, period_sources: leadSources, period_team: rules.sortRows(team, 'won_cents'), lead_shares: rules.leadShares(leadSources),
    period_reasons: rules.reasonRows(lostRows), pipeline, formulas: rules.FORMULAS,
    months: n, from: keys[0], to: keys[keys.length - 1], trend, sources, leaderboard, lost: lostJobs, reasons,
    totals: {
      jobs: jobs.length, won: won.length, lost: lost.length, open: jobs.length - won.length - lost.length,
      won_cents: value(won), close_rate_pct: pct(won.length, won.length + lost.length),
      // The same totals Job Profit shows for these jobs (contract value after change orders, every row).
      job_profit_contract_cents: profit.totals.contract_cents,
      trend_won_cents: trend.reduce((a, t) => a + t.revenue_cents, 0),
    },
    commissions_own_only: com.own_only,
  };
}
