// test/field.performance-rules.pure.test.js — lane F (2026-10-30): the performance rules and the tabbed page model.
// No database, no network. Every job below is a made-up fixture row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const r = await import('../src/field/performance-rules.js');

const NOW = new Date('2026-10-30T15:00:00Z'); // a Friday

test('RX-w2-05 range presets resolve to inclusive day windows', () => {
  assert.equal(r.RANGE_PRESETS.length, 8);
  assert.deepEqual(r.resolveRange('today', NOW), { key: 'today', label: 'Today', from: '2026-10-30', to: '2026-10-30' });
  assert.equal(r.resolveRange('last_7_days', NOW).from, '2026-10-24');
  assert.equal(r.resolveRange('last_4_weeks', NOW).from, '2026-10-03');
  assert.equal(r.resolveRange('last_3_months', NOW).from, '2026-07-30');
  assert.equal(r.resolveRange('last_12_months', NOW).from, '2025-10-30');
  assert.equal(r.resolveRange('month_to_date', NOW).from, '2026-10-01');
  assert.equal(r.resolveRange('quarter_to_date', NOW).from, '2026-10-01');
  assert.equal(r.resolveRange('quarter_to_date', new Date('2026-05-14T00:00:00Z')).from, '2026-04-01');
  assert.equal(r.resolveRange('year_to_date', NOW).from, '2026-01-01');
  assert.equal(r.resolveRange('nonsense', NOW).key, r.DEFAULT_RANGE);
});

test('RX-w2-01 weekly buckets run Sunday to Saturday and sum won value', () => {
  const rg = r.resolveRange('last_4_weeks', NOW);
  const w = r.weekBuckets(rg, [{ on: '2026-10-29', cents: 500000 }, { on: '2026-10-25', cents: 100000 }, { on: '2026-09-01', cents: 9 }, { on: '2026-10-05', cents: 7 }]);
  assert.equal(w[0].from, '2026-09-27'); assert.equal(w.at(-1).to, '2026-10-31');
  assert.ok(w.every(x => new Date(`${x.from}T00:00:00Z`).getUTCDay() === 0));
  const last = w.at(-1);
  assert.deepEqual([last.jobs, last.cents], [2, 600000]);
  assert.equal(w.reduce((a, x) => a + x.jobs, 0), 3, 'the September job is outside the range');
});

test('RX-w2-08 qualified is a bid-submitted-or-later rule, stated in the formulas', () => {
  const j = (status, extra = {}) => ({ status, won: ['Sold', 'Completed'].includes(status), lost: status === 'Canceled', price_cents: 0, ...extra });
  assert.equal(r.stateOf(j('Needs Bid')), 'new');
  assert.equal(r.stateOf(j('Bid Submitted')), 'qualified');
  assert.equal(r.stateOf(j('Sold')), 'won');
  assert.equal(r.stateOf(j('Canceled', { price_cents: 1000 })), 'lost_qualified');
  assert.equal(r.stateOf(j('Canceled')), 'unqualified');
  assert.match(r.FORMULAS.qualified, /bid is submitted/);
});

test('RX-w2-04 / 09 workflow ratios use the written formulas', () => {
  const rows = [
    { status: 'Sold', won: true, lost: false, price_cents: 10 }, { status: 'Completed', won: true, lost: false, price_cents: 10 },
    { status: 'Canceled', won: false, lost: true, price_cents: 5 }, { status: 'Canceled', won: false, lost: true, price_cents: 0 },
    { status: 'Bid Submitted', won: false, lost: false, price_cents: 5 }, { status: 'Needs Bid', won: false, lost: false, price_cents: 0 },
  ];
  const w = r.workflowRatios(rows);
  assert.deepEqual([w.leads, w.won, w.lost, w.unqualified, w.qualified], [6, 2, 2, 1, 4]);
  assert.equal(w.close_rate_pct, 40, 'won / (won + lost + unqualified) = 2 / 5');
  assert.equal(w.qualified_close_rate_pct, 50, 'won / (won + lost) = 2 / 4');
  assert.equal(w.qualified_rate_pct, 80, 'qualified / (won, lost, qualified, unqualified) = 4 / 5');
  assert.equal(r.workflowRatios([]).close_rate_pct, null, 'no jobs gives null, never 0');
});

test('RX-w2-03 days to complete averages only jobs with both dates', () => {
  const d = r.daysToComplete([{ received_on: '2026-10-01', completed_on: '2026-10-11' }, { received_on: '2026-10-01', completed_on: '2026-10-06' }, { received_on: '2026-10-01', completed_on: null }, { received_on: '2026-10-09', completed_on: '2026-10-01' }]);
  assert.deepEqual(d, { avg_days: 7.5, jobs: 2 });
  assert.deepEqual(r.daysToComplete([]), { avg_days: null, jobs: 0 });
});

test('RX-w2-10 lead share bar adds up and hides empty sources', () => {
  const s = r.leadShares([{ lead_source: 'A', leads: 3 }, { lead_source: 'B', leads: 1 }, { lead_source: 'C', leads: 0 }]);
  assert.deepEqual(s.map(x => [x.lead_source, x.share_pct]), [['A', 75], ['B', 25]]);
});

test('RX-w2-12 the standard lost reasons always show, extras are kept, order is by count', () => {
  const rows = r.reasonRows([{ lost_reason: 'Price', price_cents: 100 }, { lost_reason: 'Price', price_cents: 50 }, { lost_reason: 'Crew busy', price_cents: 1 }, { lost_reason: null, price_cents: 0 }]);
  assert.equal(rows[0].lost_reason, 'Price'); assert.equal(rows[0].jobs, 2); assert.equal(rows[0].price_cents, 150); assert.equal(rows[0].share_pct, 50);
  for (const name of r.DEFAULT_LOST_REASONS) assert.ok(rows.some(x => x.lost_reason === name), name);
  assert.ok(rows.some(x => x.lost_reason === 'Crew busy') && rows.some(x => x.lost_reason === '(no reason recorded)'));
  assert.equal(r.reasonRows([]).every(x => x.jobs === 0 && x.share_pct === null), true);
});

test('RX-w2-13 / 14 pipeline groups active jobs by status with a total', () => {
  const jobs = [{ status: 'Sold', contract_cents: 1000 }, { status: 'Sold', contract_cents: 500 }, { status: 'Paid', contract_cents: 9999 }, { status: 'Canceled', contract_cents: 7 }, { status: 'Custom Stage', contract_cents: 20 }];
  const p = r.pipelineStages(jobs, ['Needs Bid', 'Sold', 'Paid', 'Canceled']);
  assert.deepEqual(p.stages.map(s => [s.stage, s.jobs, s.value_cents]), [['Needs Bid', 0, 0], ['Sold', 2, 1500], ['Custom Stage', 1, 20]]);
  assert.deepEqual([p.total_jobs, p.total_value_cents], [3, 1520]);
});

test('RX-w2-04 sortRows sorts both ways and keeps nulls last', () => {
  const rows = [{ k: 2 }, { k: null }, { k: 9 }, { k: 5 }];
  assert.deepEqual(r.sortRows(rows, 'k', 'desc').map(x => x.k), [9, 5, 2, null]);
  assert.deepEqual(r.sortRows(rows, 'k', 'asc').map(x => x.k), [2, 5, 9, null]);
});

test('RX-w2-06 / 15 page model: tabs, ranges, formulas on every number, no sample numbers', async () => {
  const { withTabs } = await import('../src/tools/field-performance.js');
  const range = r.resolveRange('last_3_months', NOW);
  const jobs = [{ id: 1, status: 'Sold', won: true, lost: false, price_cents: 100000, contract_cents: 100000, won_on: '2026-10-20', received_on: '2026-10-01', completed_on: '2026-10-28', lead_source: 'Web', sales_rep: 'Ava' }];
  const period = {
    range, ranges: r.RANGE_PRESETS, weekly: r.weekBuckets(range, [{ on: '2026-10-20', cents: 100000 }]), won: 1, won_cents: 100000, avg_won_cents: 100000, lost: 0, lost_cents: 0,
    completion: r.daysToComplete(jobs), workflow: r.workflowRatios(jobs),
  };
  const d = { period, period_sources: [], period_team: [{ sales_rep: 'Ava', won: 1, won_cents: 100000, close_rate_pct: 100, qualified_close_rate_pct: 100, avg_won_cents: 100000 }], lead_shares: [], period_reasons: r.reasonRows([]), pipeline: r.pipelineStages(jobs, ['Sold']), formulas: r.FORMULAS };
  const usd = c => (c == null ? '—' : `$${c / 100}`); const dollars = c => (c == null ? null : c / 100); const pt = v => (v == null ? '—' : `${v}%`);
  const base = { state: 'ok', kpis: [{ label: 'Base', value: 1 }], charts: [], tables: [1, 2, 3, { title: 'Lost jobs' }, { title: 'Lost reasons' }], source: { name: 'RankHub', fetchedAt: '2026-10-30T00:00:00Z', cost: 0 }, extra: {} };
  const ctx = tab => ({ project: { id: 7 }, req: { query: { tab, sort: 'avg_won_cents', dir: 'asc' } } });
  const ov = withTabs(ctx('overview'), base, d, usd, dollars, pt);
  assert.deepEqual(ov.head.tabs.map(t => t.label), ['Overview', 'Workflow', 'Pipeline', 'Lost jobs']);
  assert.ok(ov.head.tabs[0].active);
  assert.equal(ov.actions.length, 8);
  assert.match(ov.kpis.find(k => k.label === 'Days to complete').value, /27 days/);
  assert.match(ov.kpis.find(k => k.label === 'Average job size').sub, /divided by the number of won jobs/);
  assert.equal(ov.charts[0].id, 'perf-weekly');
  assert.ok(ov.source.fetchedAt && ov.source.name);
  const wf = withTabs(ctx('workflow'), base, d, usd, dollars, pt);
  assert.ok(wf.kpis.every(k => k.sub), 'every workflow tile carries its formula or source');
  const pl = withTabs(ctx('pipeline'), base, d, usd, dollars, pt);
  assert.equal(pl.kpis[1].value, '$1000');
  assert.deepEqual(withTabs(ctx('lost'), base, d, usd, dollars, pt).tables.map(t => t.title), ['Lost jobs', 'Lost reasons']);
  assert.ok(!/sample|demo/i.test(JSON.stringify([ov, wf, pl])), 'no sample or demo numbers are ever shown');
});
