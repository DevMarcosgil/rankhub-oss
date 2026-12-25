// Marketing experiment tracker — hypotheses run against REAL campaigns.
// An experiment (migration 909, strategy_experiments) names one real
// strategy_campaigns campaign, the variable being tested, a baseline round
// range and a test round range (1-based indexes into that campaign's
// rounds_json), a success metric and a threshold declared up front. An
// optional control campaign can supply the baseline side instead.
// The result is computed on read from the campaigns' real rounds only —
// the comparison pattern of the lab's market-channels.js (paired baseline
// vs variant, compared before any verdict) applied to entered journal
// rounds: spend, leads, revenue, CAC (spend / leads) and contribution
// (revenue − variable costs − spend), all integer cents. Nothing here
// reads or writes game state (ros_learning_records) and no number is
// simulated: a side with no rounds in its range yields verdict
// 'insufficient_data', never a verdict.
import { fail, idOf, str, txRetry } from '../crm/store.js';
import { campaignBook } from './campaign-store.js';

export const EXPERIMENT_ROOT = '/ros/grow/experiments';
export const METRICS = ['cac', 'contribution', 'leads', 'revenue'];
export const VARIABLE_KINDS = ['channel', 'tactic', 'market'];
export const STATUSES = ['planned', 'running', 'decided'];

const ids = s => [s.workspaceId, s.projectId];
const text = (v, label, max = 240) => str(v, { min: 1, max, label });

export function summarizeRounds(rounds, from, to) {
  const picked = (rounds || []).slice(from - 1, to);
  const sum = k => picked.reduce((n, r) => n + Number(r[k] || 0), 0);
  const spend = sum('spent'), leads = sum('leads'), revenue = sum('revenue'), costs = sum('costs');
  return {
    rounds: picked.length, from, to, spend, leads, won: sum('won'), revenue, costs,
    contribution: revenue - costs - spend,
    cac: leads ? Math.round(spend / leads) : null,
  };
}

export function metricValue(summary, metric) {
  if (!summary || summary.rounds === 0) return null;
  if (metric === 'cac') return summary.cac;
  if (metric === 'contribution') return summary.contribution;
  if (metric === 'leads') return summary.leads;
  if (metric === 'revenue') return summary.revenue;
  return null;
}

// CAC is a lower-is-better metric; every other supported metric is
// higher-is-better. The threshold is the test side's declared bar.
export function evaluateExperiment(exp, baseline, testSide) {
  const value = metricValue(testSide, exp.metric);
  if (!baseline?.rounds || !testSide?.rounds || value === null)
    return { baseline, test: testSide, metricValue: value, verdict: 'insufficient_data' };
  const met = exp.metric === 'cac' ? value <= Number(exp.threshold) : value >= Number(exp.threshold);
  return { baseline, test: testSide, metricValue: value, verdict: met ? 'met' : 'not_met' };
}

export function experimentResult(exp, campaignsById) {
  const campaign = campaignsById.get(Number(exp.campaign_id ?? exp.campaignId));
  const controlId = exp.control_campaign_id ?? exp.controlCampaignId;
  const baselineCampaign = controlId != null ? campaignsById.get(Number(controlId)) : campaign;
  const baseline = baselineCampaign
    ? summarizeRounds(baselineCampaign.rounds, exp.baseline_from ?? exp.baselineFrom, exp.baseline_to ?? exp.baselineTo)
    : { rounds: 0, spend: 0, leads: 0, won: 0, revenue: 0, costs: 0, contribution: 0, cac: null };
  const testSide = campaign
    ? summarizeRounds(campaign.rounds, exp.test_from ?? exp.testFrom, exp.test_to ?? exp.testTo)
    : { rounds: 0, spend: 0, leads: 0, won: 0, revenue: 0, costs: 0, contribution: 0, cac: null };
  return evaluateExperiment(exp, baseline, testSide);
}

function roundNo(v, label) {
  const n = idOf(v, label);
  if (n > 1000) fail(400, 'Check ' + label + '.');
  return n;
}
function thresholdFor(b) {
  const metric = text(b.metric, 'Success metric', 16);
  if (!METRICS.includes(metric)) fail(400, 'Choose a success metric.');
  const raw = text(b.threshold, 'Success threshold', 14);
  if (metric === 'leads') {
    if (!/^\d+$/.test(raw)) fail(400, 'Enter the lead threshold as a whole number.');
    return { metric, threshold: Number(raw) };
  }
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) fail(400, 'Check the success threshold.');
  const [a, c = ''] = raw.split('.');
  return { metric, threshold: Number(a) * 100 + Number(c.padEnd(2, '0')) };
}

export function experimentInput(b) {
  const variableKind = text(b.variableKind, 'Variable kind', 16);
  if (!VARIABLE_KINDS.includes(variableKind)) fail(400, 'Choose what is being tested: channel, tactic or market.');
  const status = b.status === undefined ? 'planned' : text(b.status, 'Status', 12);
  if (!STATUSES.includes(status)) fail(400, 'Choose a status: planned, running or decided.');
  const baselineFrom = roundNo(b.baselineFrom, 'Baseline first round');
  const baselineTo = roundNo(b.baselineTo, 'Baseline last round');
  const testFrom = roundNo(b.testFrom, 'Test first round');
  const testTo = roundNo(b.testTo, 'Test last round');
  if (baselineTo < baselineFrom || testTo < testFrom) fail(400, 'Each period must end on or after it starts.');
  const control = b.controlCampaign === undefined || b.controlCampaign === '' || b.controlCampaign === null
    ? null : idOf(b.controlCampaign, 'Control campaign');
  const campaign = idOf(b.campaign, 'Campaign');
  if (control !== null && control === campaign) fail(400, 'The control campaign must differ from the test campaign.');
  if (control === null && testFrom <= baselineTo) fail(400, 'The test period must start after the baseline period ends.');
  return {
    campaign, control,
    hypothesis: text(b.hypothesis, 'Hypothesis', 500),
    variableKind, variableLabel: text(b.variableLabel, 'Variable', 240),
    baselineFrom, baselineTo, testFrom, testTo, status,
    ...thresholdFor(b),
  };
}

const rowShape = row => ({
  id: row.id, campaignId: row.campaign_id, controlCampaignId: row.control_campaign_id,
  campaignMarket: row.campaign_market || null, vertical: row.vertical,
  hypothesis: row.hypothesis, variableKind: row.variable_kind, variableLabel: row.variable_label,
  baselineFrom: row.baseline_from, baselineTo: row.baseline_to,
  testFrom: row.test_from, testTo: row.test_to,
  metric: row.metric, threshold: Number(row.threshold), status: row.status,
});

export async function experimentBook(s, vertical) {
  const books = vertical
    ? [[vertical, await campaignBook(s, vertical)]]
    : [['services', await campaignBook(s, 'services')], ['realty', await campaignBook(s, 'realty')]];
  const campaigns = books.flatMap(([v, book]) => book.campaigns.map(c => ({ ...c, vertical: v })));
  const byId = new Map(campaigns.map(c => [c.id, c]));
  return txRetry(async db => {
    const rows = await db.all(`SELECT e.*, c.market AS campaign_market FROM strategy_experiments e
      LEFT JOIN strategy_campaigns c ON c.id=e.campaign_id AND c.workspace_id=e.workspace_id AND c.project_id=e.project_id
      WHERE e.workspace_id=? AND e.project_id=? ${vertical ? 'AND e.vertical=?' : ''} ORDER BY e.id DESC`,
      vertical ? [...ids(s), vertical] : ids(s));
    const experiments = rows.map(row => {
      const exp = rowShape(row);
      return { ...exp, result: experimentResult({ ...exp, campaign_id: exp.campaignId, control_campaign_id: exp.controlCampaignId, baseline_from: exp.baselineFrom, baseline_to: exp.baselineTo, test_from: exp.testFrom, test_to: exp.testTo }, byId) };
    });
    return {
      experiments,
      campaigns: campaigns.map(c => ({ id: c.id, market: c.market, vertical: c.vertical, state: c.state, rounds: c.rounds.length, tactic: c.plan?.tactic || null })),
      source: 'Campaign journal rounds (entered by owner) · strategy_campaigns rounds',
    };
  });
}

export function saveExperiment(s, vertical, b) {
  return txRetry(async db => {
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', ids(s))) fail(404, 'Business not found.');
    const input = experimentInput(b);
    const campaign = await db.get('SELECT id FROM strategy_campaigns WHERE workspace_id=? AND project_id=? AND vertical=? AND id=?',
      [...ids(s), vertical, input.campaign]);
    if (!campaign) fail(404, 'Campaign not found.');
    if (input.control !== null) {
      const control = await db.get('SELECT id FROM strategy_campaigns WHERE workspace_id=? AND project_id=? AND vertical=? AND id=?',
        [...ids(s), vertical, input.control]);
      if (!control) fail(404, 'Control campaign not found.');
    }
    const values = [input.campaign, input.control, input.hypothesis, input.variableKind, input.variableLabel,
      input.baselineFrom, input.baselineTo, input.testFrom, input.testTo, input.metric, input.threshold, input.status];
    if (b.id !== undefined && b.id !== '') {
      const id = idOf(b.id, 'Experiment');
      const existing = await db.get('SELECT id FROM strategy_experiments WHERE workspace_id=? AND project_id=? AND vertical=? AND id=? FOR UPDATE',
        [...ids(s), vertical, id]);
      if (!existing) fail(404, 'Experiment not found.');
      await db.run(`UPDATE strategy_experiments SET campaign_id=?, control_campaign_id=?, hypothesis=?,
        variable_kind=?, variable_label=?, baseline_from=?, baseline_to=?, test_from=?, test_to=?,
        metric=?, threshold=?, status=? WHERE workspace_id=? AND project_id=? AND vertical=? AND id=?`,
        [...values, ...ids(s), vertical, id]);
      return { id };
    }
    const created = await db.run(`INSERT INTO strategy_experiments
      (workspace_id,project_id,campaign_id,control_campaign_id,vertical,hypothesis,variable_kind,variable_label,
       baseline_from,baseline_to,test_from,test_to,metric,threshold,status,owner_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [...ids(s), ...values.slice(0, 2), vertical, ...values.slice(2), s.userId]);
    return { id: created.insertId };
  });
}
