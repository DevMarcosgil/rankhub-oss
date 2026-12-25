// R-102 RSI SEO/AEO Loop — CRR. Pure tests: catalog + flag gating, the 11
// finding types, the Tier fence, append-only pre-registration, keep/kill
// grading vs holdout, the quarterly self-grade (planted synthetic quarter),
// and measurement integrity (SERP depth cap, per-engine Share-of-Model).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { getRoutine, listRoutinesForEnv } from '../src/flows/routines.js';
import {
  RSI_FLAG,
  RSI_FINDING_TYPES,
  RSI_CADENCES,
  isRsiSeoAeoEnabled,
  routeRsiAction,
  createRsiExperimentRegistry,
  gradeExperiment,
  computeQuarterGrade,
  clampSerpDepth,
  computeShareOfModel,
  rejectBlendedScore,
  scanRsiSeoAeo,
  RSI_DEFAULT_CONFIG,
  bumpConfigVersion,
} from '../src/flows/rsi-seo.js';

const SCOPE = { workspaceId: 1, projectId: 2 };

test('catalog: R-102 is the RSI SEO/AEO Loop, a scan routine behind its own flag', () => {
  const r = getRoutine('R-102');
  assert.ok(r);
  assert.equal(r.key, 'rsi-seo-aeo-loop');
  assert.equal(r.kind, 'scan');
  assert.equal(r.flag, RSI_FLAG);
  assert.equal(RSI_FLAG, 'FLOWS_RSI_SEO_AEO');
});

test('flag: FLOWS_RSI_SEO_AEO default OFF hides R-102 from the routine list; ON shows it', () => {
  assert.equal(isRsiSeoAeoEnabled({}), false);
  assert.equal(isRsiSeoAeoEnabled({ FLOWS_RSI_SEO_AEO: '0' }), false);
  assert.equal(isRsiSeoAeoEnabled({ FLOWS_RSI_SEO_AEO: '1' }), true);
  const off = listRoutinesForEnv({});
  assert.equal(off.some((r) => r.routine_id === 'R-102'), false);
  // Existing routines are unaffected by the RSI flag.
  assert.equal(off.some((r) => r.routine_id === 'R-101'), true);
  const on = listRoutinesForEnv({ FLOWS_RSI_SEO_AEO: '1' });
  assert.equal(on.some((r) => r.routine_id === 'R-102'), true);
});

test('finding types: exactly the 11 from the spec, all fitting check_key VARCHAR(64)', () => {
  assert.deepEqual([...RSI_FINDING_TYPES].sort(), [
    'cell_movement',
    'decision_queue_item',
    'demand_event',
    'gbp_experiment_result',
    'holdout_contamination',
    'instrumentation_gap',
    'loop_health_warning',
    'rsi_calibration_grade',
    'rsi_experiment_proposed',
    'rsi_forecast_due',
    'rsi_kill_recommended',
  ].sort());
  for (const t of RSI_FINDING_TYPES) assert.ok(t.length <= 64, t);
});

test('cadences: six sub-routines D/W/M/Q/A/E as variants of R-102, not separate R-numbers', () => {
  assert.deepEqual(Object.keys(RSI_CADENCES).sort(), ['A', 'D', 'E', 'M', 'Q', 'W']);
  assert.equal(RSI_CADENCES.D.key, 'rsi-seo-aeo-loop-daily');
  assert.equal(RSI_CADENCES.W.key, 'rsi-seo-aeo-loop-weekly');
  assert.equal(RSI_CADENCES.M.key, 'rsi-seo-aeo-loop-monthly');
  assert.equal(RSI_CADENCES.Q.key, 'rsi-seo-aeo-loop-quarterly');
  assert.equal(RSI_CADENCES.A.key, 'rsi-seo-aeo-loop-annual');
  assert.equal(RSI_CADENCES.E.key, 'rsi-seo-aeo-loop-event');
  for (const c of Object.values(RSI_CADENCES)) assert.equal(c.routine_id, 'R-102');
});

test('tier fence: Tier 3 action types enqueue as decision items and NEVER execute', () => {
  for (const type of ['send', 'publish', 'submit_listing', 'file_redressal', 'payment', 'delete', 'spend']) {
    const r = routeRsiAction({ type });
    assert.equal(r.tier, 3, type);
    assert.equal(r.route, 'enqueue_decision', type);
  }
});

test('tier fence: Tier 2 drafts execute as drafts; unknown types fail closed to the queue', () => {
  for (const type of ['draft', 'analysis', 'queue_entry', 'brief']) {
    const r = routeRsiAction({ type });
    assert.equal(r.tier, 2, type);
    assert.equal(r.route, 'execute_draft', type);
  }
  const unknown = routeRsiAction({ type: 'teleport_the_business' });
  assert.equal(unknown.route, 'enqueue_decision');
  assert.equal(routeRsiAction({}).route, 'enqueue_decision');
  assert.equal(routeRsiAction(null).route, 'enqueue_decision');
});

function validExperiment(overrides = {}) {
  return {
    experiment_key: 'exp-001',
    cadence: 'W',
    cell_key: 'richmond-center',
    service_key: 'roof-repair',
    tactic_family: 'PATCH',
    hypothesis: 'Patching the leak page lifts Richmond grid positions and calls.',
    forecast: {
      diagnostic: { metric: 'grid_avg_position_delta', low: 2, high: 5 },
      primary: { metric: 'calls_delta', low: 1, high: 3 },
    },
    win_criterion: { diagnostic_at_least: 2, primary_at_least: 1 },
    kill_criterion: { diagnostic_at_most: 0, primary_at_most: 0 },
    kill_action: { type: 'draft', description: 'Merge the page back and stop the tactic.' },
    holdout_cells: ['hazard-jackson'],
    method: { grid_points: 9, prompt_runs_per_engine: 10, window_days: 60 },
    due_at: '2027-02-19T00:00:00.000Z',
    ...overrides,
  };
}

test('pre-registration: a complete experiment registers and is returned frozen', async () => {
  const reg = createRsiExperimentRegistry({ inMemory: true });
  const rec = await reg.register(SCOPE, validExperiment());
  assert.equal(rec.experiment_key, 'exp-001');
  assert.equal(rec.status, 'registered');
  assert.ok(Object.isFrozen(rec));
  assert.ok(Object.isFrozen(rec.forecast));
  assert.throws(() => { rec.forecast.primary.low = 99; }, TypeError);
  const stored = await reg.get(SCOPE, 'exp-001');
  assert.equal(stored.forecast.primary.low, 1);
});

test('pre-registration: no kill criterion, no forecast, no holdout — no registration', async () => {
  const reg = createRsiExperimentRegistry({ inMemory: true });
  await assert.rejects(() => reg.register(SCOPE, validExperiment({ kill_criterion: null })), /kill_criterion/);
  await assert.rejects(() => reg.register(SCOPE, validExperiment({ forecast: { diagnostic: { low: 1, high: 2 } } })), /forecast\.primary/);
  await assert.rejects(() => reg.register(SCOPE, validExperiment({ holdout_cells: [] })), /holdout/);
  await assert.rejects(() => reg.register(SCOPE, validExperiment({ hypothesis: '' })), /hypothesis/);
});

test('pre-registration: append-only — duplicate keys and forecast mutation are impossible', async () => {
  const reg = createRsiExperimentRegistry({ inMemory: true });
  await reg.register(SCOPE, validExperiment());
  await assert.rejects(() => reg.register(SCOPE, validExperiment()), /already_registered/);
  assert.equal(typeof reg.updateForecast, 'undefined');
  assert.equal(typeof reg.updateCriteria, 'undefined');
  // A grade is recorded exactly once; a second grade cannot rewrite history.
  await reg.appendGrade(SCOPE, 'exp-001', { verdict: 'keep', graded_at: '2027-02-19T00:00:00.000Z' });
  await assert.rejects(() => reg.appendGrade(SCOPE, 'exp-001', { verdict: 'kill' }), /already_graded/);
});

test('grading: win met with a flat holdout and primary up = keep', () => {
  const g = gradeExperiment(validExperiment(), {
    diagnostic_delta: 3, primary_delta: 2, holdout_diagnostic_delta: 0, holdout_contaminated: false,
  });
  assert.equal(g.verdict, 'keep');
});

test('grading: kill criterion met = kill, carrying the registered kill action', () => {
  const g = gradeExperiment(validExperiment(), {
    diagnostic_delta: -1, primary_delta: 0, holdout_diagnostic_delta: 0, holdout_contaminated: false,
  });
  assert.equal(g.verdict, 'kill');
  assert.equal(g.finding_type, 'rsi_kill_recommended');
  assert.equal(g.kill_action.description, 'Merge the page back and stop the tactic.');
});

test('grading: diagnostic win with flat primary is unproven, never keep (anti-Goodhart)', () => {
  const g = gradeExperiment(validExperiment(), {
    diagnostic_delta: 4, primary_delta: 0, holdout_diagnostic_delta: 0, holdout_contaminated: false,
  });
  assert.equal(g.verdict, 'unproven');
  assert.match(g.reason, /primary/);
});

test('grading: holdout moved the same as test = not attributable to us', () => {
  const g = gradeExperiment(validExperiment(), {
    diagnostic_delta: 3, primary_delta: 2, holdout_diagnostic_delta: 3, holdout_contaminated: false,
  });
  assert.equal(g.verdict, 'unproven');
  assert.equal(g.reason, 'not_attributable');
});

test('grading: contaminated holdout voids the experiment', () => {
  const g = gradeExperiment(validExperiment(), {
    diagnostic_delta: 3, primary_delta: 2, holdout_diagnostic_delta: 0, holdout_contaminated: true,
  });
  assert.equal(g.verdict, 'unproven');
  assert.equal(g.reason, 'holdout_contaminated');
  assert.equal(g.finding_type, 'holdout_contamination');
});

// Planted synthetic quarter: known verdicts, one contaminated holdout, and a
// second planted quarter with zero kills that must trip the health warning.
function syntheticQuarter() {
  return [
    { verdict: 'keep', forecast_hit: true, calibration_error: 0.5, holdout_reported: true, diagnostic_delta: 3, primary_delta: 2 },
    { verdict: 'keep', forecast_hit: true, calibration_error: 1.0, holdout_reported: true, diagnostic_delta: 2, primary_delta: 1 },
    { verdict: 'kill', forecast_hit: false, calibration_error: 2.0, holdout_reported: true, diagnostic_delta: -1, primary_delta: 0 },
    { verdict: 'unproven', forecast_hit: null, calibration_error: null, holdout_reported: true, reason: 'holdout_contaminated', diagnostic_delta: 3, primary_delta: 2 },
    { verdict: 'unproven', forecast_hit: null, calibration_error: null, holdout_reported: true, reason: 'not_attributable', diagnostic_delta: 3, primary_delta: 2 },
  ];
}

test('self-grade: planted synthetic quarter grades correctly', () => {
  const q = computeQuarterGrade(syntheticQuarter());
  assert.equal(q.experiments_graded, 5);
  assert.equal(q.keeps, 2);
  assert.equal(q.kills, 1);
  assert.equal(q.unproven, 2);
  assert.ok(q.kill_rate > 0);
  assert.equal(q.attribution_rate, 3 / 5);
  assert.equal(q.calibration.n, 3);
  assert.equal(q.calibration.hit_rate, 2 / 3);
  assert.equal(q.calibration.mean_abs_error, (0.5 + 1.0 + 2.0) / 3);
  assert.equal(q.holdout_honesty.reported_pct, 1);
  assert.equal(q.holdout_honesty.not_attributable_count, 1);
  assert.equal(q.warnings.includes('zero_kills'), false);
});

test('self-grade: a zero-kill quarter trips loop_health_warning', () => {
  const q = computeQuarterGrade([
    { verdict: 'keep', forecast_hit: true, calibration_error: 0.5, holdout_reported: true, diagnostic_delta: 2, primary_delta: 1 },
    { verdict: 'unproven', forecast_hit: null, calibration_error: null, holdout_reported: true, diagnostic_delta: 1, primary_delta: 0 },
  ]);
  assert.equal(q.kills, 0);
  assert.equal(q.warnings.includes('zero_kills'), true);
});

test('self-grade: diagnostics up while primary is down is flagged as Goodhart risk on the first line', () => {
  const q = computeQuarterGrade([
    { verdict: 'unproven', forecast_hit: false, calibration_error: 3, holdout_reported: true, diagnostic_delta: 5, primary_delta: -2 },
    { verdict: 'kill', forecast_hit: false, calibration_error: 2, holdout_reported: true, diagnostic_delta: 4, primary_delta: -1 },
  ]);
  assert.equal(q.goodhart_flag, true);
  assert.match(q.headline, /diagnostic/i);
});

test('measurement integrity: SERP depth above 30 is clamped and labelled', () => {
  assert.deepEqual(clampSerpDepth(100), { depth: 30, clamped: true, requested: 100 });
  assert.deepEqual(clampSerpDepth(30), { depth: 30, clamped: false, requested: 30 });
  assert.deepEqual(clampSerpDepth(10), { depth: 10, clamped: false, requested: 10 });
});

test('measurement integrity: Share-of-Model is per-engine with n, and a blended score is rejected', () => {
  const samples = [
    { engine: 'chatgpt', named: true, cited: true },
    { engine: 'chatgpt', named: true, cited: false },
    { engine: 'chatgpt', named: false, cited: false },
    { engine: 'perplexity', named: true, cited: true },
  ];
  const som = computeShareOfModel(samples);
  assert.deepEqual(Object.keys(som).sort(), ['chatgpt', 'perplexity']);
  assert.equal(som.chatgpt.runs, 3);
  assert.equal(som.chatgpt.named_rate, 2 / 3);
  assert.equal(som.perplexity.runs, 1);
  assert.equal('blended' in som, false);
  assert.throws(() => rejectBlendedScore({ blended: 0.5 }), /blended/);
  assert.throws(() => rejectBlendedScore({ ai_visibility_score: 42 }), /blended/);
  assert.doesNotThrow(() => rejectBlendedScore(som));
});

function fakePool({ experiments = [], failExperiments = false } = {}) {
  return {
    async query(sql) {
      if (sql.includes('va_rsi_experiments')) {
        if (failExperiments) throw new Error('table missing');
        return [experiments];
      }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

test('scan: overdue ungraded forecasts surface as rsi_forecast_due; unproven call tracking surfaces daily', async () => {
  const pool = fakePool({
    experiments: [
      { experiment_key: 'exp-old', status: 'registered', due_at: '2026-12-01 00:00:00', tactic_family: 'PATCH' },
      { experiment_key: 'exp-future', status: 'registered', due_at: '2027-06-01 00:00:00', tactic_family: 'PATCH' },
      { experiment_key: 'exp-done', status: 'graded', due_at: '2026-12-01 00:00:00', tactic_family: 'PATCH' },
    ],
  });
  const findings = await scanRsiSeoAeo(pool, SCOPE, { now: new Date('2026-12-20T12:00:00Z'), instrumentation: { callTracking: 'not_deployed' } });
  const due = findings.filter((f) => f.check_key === 'rsi_forecast_due');
  assert.equal(due.length, 1);
  assert.equal(due[0].detail.experiment_key, 'exp-old');
  const gap = findings.filter((f) => f.check_key === 'instrumentation_gap');
  assert.equal(gap.length, 1);
  assert.match(gap[0].title, /unproven/i);
});

test('scan: a missing experiments store degrades to an instrumentation_gap finding, never a crash or invented data', async () => {
  const findings = await scanRsiSeoAeo(fakePool({ failExperiments: true }), SCOPE, {
    now: new Date('2026-12-20T12:00:00Z'),
    instrumentation: { callTracking: 'live' },
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].check_key, 'instrumentation_gap');
});

test('config: defaults carry the open §12 decisions undecided; measurement changes start a new baseline label', () => {
  assert.equal(RSI_DEFAULT_CONFIG.skill_revision_authority, 'per_revision_tap');
  assert.equal(RSI_DEFAULT_CONFIG.spend_cap_cents, null);
  assert.equal(RSI_DEFAULT_CONFIG.holdout_cells, null);
  const bumped = bumpConfigVersion(RSI_DEFAULT_CONFIG, 'prompt_panel_version');
  assert.equal(bumped.prompt_panel_version, RSI_DEFAULT_CONFIG.prompt_panel_version + 1);
  assert.notEqual(bumped.baseline_label, RSI_DEFAULT_CONFIG.baseline_label);
  const untouched = bumpConfigVersion(RSI_DEFAULT_CONFIG, 'notes');
  assert.equal(untouched.baseline_label, RSI_DEFAULT_CONFIG.baseline_label);
});

test('migration 901: additive, idempotent va_rsi_experiments table exists in the tree', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const path = join(here, '..', 'migrations', '901_rsi_seo_aeo_experiments.sql');
  assert.ok(existsSync(path), 'migration 901 file missing');
  const sql = readFileSync(path, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS va_rsi_experiments/);
  assert.match(sql, /UNIQUE KEY uq_rsi_experiment \(workspace_id, project_id, experiment_key\)/);
});
