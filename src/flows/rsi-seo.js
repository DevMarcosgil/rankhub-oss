// R-102 — RSI SEO/AEO Loop — CRR (spec:
// your_files/rankhub-rsi-seo-aeo-routine-spec-2026-12-20.md).
//
// One routine that runs a project's SEO/AEO program as a bounded recursive
// self-improvement loop: Sense → Hypothesize → Pre-register → Gate → Deploy
// → Measure vs holdout → Keep/Kill → Ledger. The loop may improve its
// tactics, prompt panels, briefs and experiment allocation; it may NEVER
// change goals, gates, copy doctrine or the verified-proof rule (spec §2.3).
//
// Hard fences enforced HERE, in code, not by prompt instruction:
//   - Tier 3 action types (sends, publishes, submissions, filings,
//     payments, deletes, spend) can only enqueue as decision_queue_item
//     findings — routeRsiAction has no path that executes them.
//   - Pre-registration is append-only: the registry exposes no update path
//     for forecast/criteria fields, records are deep-frozen, and a grade
//     can be appended exactly once.
//   - Measurement integrity: Google SERP depth is clamped to 30 (Dec 16,
//     2026 SERP wall) and Share-of-Model is per-engine only — no code path
//     produces a blended AI visibility score.
//   - The primary metric is measured calls → jobs → margin; a diagnostic
//     win with a flat/down primary metric grades "unproven", never "keep"
//     (anti-Goodhart, spec §2.4).
//
// This module is inert unless FLOWS_RSI_SEO_AEO=1 (and the parent routines
// system FLOWS_ROUTINES is on): the catalog entry is hidden from
// listRoutinesForEnv when the flag is off, and the flows-plugin run routes
// refuse the routine's key.

export const RSI_FLAG = 'FLOWS_RSI_SEO_AEO';
export const RSI_ROUTINE_ID = 'R-102';
export const RSI_ROUTINE_KEY = 'rsi-seo-aeo-loop';

export function isRsiSeoAeoEnabled(env = process.env) {
  return String(env?.[RSI_FLAG] ?? '0') === '1';
}

// The 11 finding types (spec §6). All fit va_routine_findings.check_key
// VARCHAR(64). The forecast/grade payloads ride detail_json — no schema
// change needed for the types themselves.
export const RSI_FINDING_TYPES = Object.freeze([
  'rsi_experiment_proposed',
  'rsi_forecast_due',
  'rsi_kill_recommended',
  'rsi_calibration_grade',
  'gbp_experiment_result',
  'cell_movement',
  'holdout_contamination',
  'loop_health_warning',
  'instrumentation_gap',
  'demand_event',
  'decision_queue_item',
]);

// Cadence sub-routines (spec §4): scheduled variants of R-102, NOT separate
// R-numbers.
export const RSI_CADENCES = Object.freeze({
  D: Object.freeze({ routine_id: RSI_ROUTINE_ID, key: 'rsi-seo-aeo-loop-daily', name: 'Morning Sense', schedule: 'daily ~06:30 ET, after R-57 Double Blog' }),
  W: Object.freeze({ routine_id: RSI_ROUTINE_ID, key: 'rsi-seo-aeo-loop-weekly', name: 'Cell & Experiment Read', schedule: 'weekly (Mon)' }),
  M: Object.freeze({ routine_id: RSI_ROUTINE_ID, key: 'rsi-seo-aeo-loop-monthly', name: 'Full Measurement & Ledger', schedule: 'monthly, aligned to the AEO Dominance re-run' }),
  Q: Object.freeze({ routine_id: RSI_ROUTINE_ID, key: 'rsi-seo-aeo-loop-quarterly', name: 'Self-Grade & Re-Segment', schedule: 'quarterly' }),
  A: Object.freeze({ routine_id: RSI_ROUTINE_ID, key: 'rsi-seo-aeo-loop-annual', name: 'Full Regrade', schedule: 'annual' }),
  E: Object.freeze({ routine_id: RSI_ROUTINE_ID, key: 'rsi-seo-aeo-loop-event', name: 'Event-Triggered', schedule: 'on trigger (storm, core update, competitor move, review milestone, suspension/redressal)' }),
});

// ---------------------------------------------------------------------------
// Tier fence (spec §2.3.2 + §3 Step 4). Tier 3 = sends, publishes, listing
// submissions, redressal filings, payments/money, deletes, spend. Those can
// only ever enqueue as a decision_queue_item for Marcos's tap. Unknown
// action types fail closed into the same queue.
// ---------------------------------------------------------------------------
export const RSI_TIER3_ACTION_TYPES = Object.freeze([
  'send', 'publish', 'submit_listing', 'file_redressal', 'payment', 'delete', 'spend',
]);
export const RSI_TIER2_ACTION_TYPES = Object.freeze([
  'draft', 'analysis', 'queue_entry', 'brief',
]);

export function routeRsiAction(action) {
  const type = String(action?.type || '');
  if (RSI_TIER3_ACTION_TYPES.includes(type)) {
    return { tier: 3, route: 'enqueue_decision', finding_type: 'decision_queue_item' };
  }
  if (RSI_TIER2_ACTION_TYPES.includes(type)) {
    return { tier: 2, route: 'execute_draft' };
  }
  // Fail closed: anything unrecognised waits for a human, it never executes.
  return { tier: 3, route: 'enqueue_decision', finding_type: 'decision_queue_item', reason: 'unknown_action_type' };
}

// ---------------------------------------------------------------------------
// Project config (spec §9.4). Measurement-bearing fields are versioned;
// changing one starts a new labelled baseline. The spec §12 open decisions
// ship UNDECIDED: spend ceiling unset (null), holdout set unconfirmed
// (null), skill revisions tapped individually.
// ---------------------------------------------------------------------------
export const RSI_MEASUREMENT_FIELDS = Object.freeze([
  'prompt_panel_version', 'keyword_set_version', 'grid_set_version',
]);

export const RSI_DEFAULT_CONFIG = Object.freeze({
  baseline_label: 'baseline-v1',
  prompt_panel_version: 1,
  keyword_set_version: 1,
  grid_set_version: 1,
  spend_cap_cents: null,
  holdout_cells: null,
  skill_revision_authority: 'per_revision_tap',
});

export function bumpConfigVersion(config, field, now = new Date()) {
  if (!RSI_MEASUREMENT_FIELDS.includes(field)) return { ...config };
  const next = { ...config, [field]: Number(config[field] || 1) + 1 };
  const stamp = now.toISOString().slice(0, 10);
  next.baseline_label = `baseline-${stamp}-p${next.prompt_panel_version}k${next.keyword_set_version}g${next.grid_set_version}`;
  return next;
}

// ---------------------------------------------------------------------------
// Measurement integrity (spec §5.2 + §5.4).
// ---------------------------------------------------------------------------
export function clampSerpDepth(depth) {
  const requested = Number(depth) || 10;
  if (requested > 30) return { depth: 30, clamped: true, requested };
  return { depth: requested, clamped: false, requested };
}

// Per-engine Share-of-Model: rates with their n, grouped by engine, always.
// There is deliberately no blended/aggregate score anywhere in this module.
export function computeShareOfModel(samples = []) {
  const byEngine = {};
  for (const s of samples) {
    const engine = String(s?.engine || 'unknown');
    const e = byEngine[engine] || (byEngine[engine] = { runs: 0, named: 0, cited: 0 });
    e.runs += 1;
    if (s.named) e.named += 1;
    if (s.cited) e.cited += 1;
  }
  for (const e of Object.values(byEngine)) {
    e.named_rate = e.runs ? e.named / e.runs : 0;
    e.cited_rate = e.runs ? e.cited / e.runs : 0;
  }
  return byEngine;
}

// Guard used on any scoreboard object leaving the loop: a blended AI
// visibility score is fake precision (engines share ~8% of citations) and
// must never be computed or carried.
export function rejectBlendedScore(obj) {
  if (obj && typeof obj === 'object' && ('blended' in obj || 'ai_visibility_score' in obj)) {
    throw new Error('blended_ai_score_forbidden: per-engine scoreboards only');
  }
  return obj;
}

// ---------------------------------------------------------------------------
// Pre-registration registry (spec §3 Step 3 + §9.6). Append-only by shape:
// register() validates and stores a deep-frozen record; appendGrade()
// records the verdict exactly once; there is NO update path for forecast
// or criteria fields. The SQL path mirrors this — its only UPDATE touches
// status/grade columns, never the registration payload.
// ---------------------------------------------------------------------------
function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

function validateExperiment(exp) {
  if (!exp || typeof exp !== 'object') throw new Error('experiment_required');
  if (!exp.experiment_key) throw new Error('experiment_key_required');
  if (!String(exp.hypothesis || '').trim()) throw new Error('hypothesis_required');
  if (!exp.forecast || typeof exp.forecast !== 'object') throw new Error('forecast_required');
  if (!exp.forecast.diagnostic) throw new Error('forecast.diagnostic_required');
  if (!exp.forecast.primary) throw new Error('forecast.primary_required');
  if (!exp.win_criterion) throw new Error('win_criterion_required');
  if (!exp.kill_criterion) throw new Error('kill_criterion_required: an experiment with no kill criterion cannot register');
  if (!Array.isArray(exp.holdout_cells) || exp.holdout_cells.length === 0) {
    throw new Error('holdout_cells_required: every experiment needs an untouched holdout');
  }
  if (!exp.method) throw new Error('method_required');
  return exp;
}

export function createRsiExperimentRegistry({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createRsiExperimentRegistry requires a MariaDB pool unless inMemory: true is explicitly passed');
  }
  const mem = [];

  async function register(scope, exp, now = new Date()) {
    validateExperiment(exp);
    const record = deepFreeze({
      ...structuredClone(exp),
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      status: 'registered',
      registered_at: now.toISOString(),
      grade: null,
    });
    if (inMemory) {
      const dupe = mem.find((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && r.experiment_key === exp.experiment_key);
      if (dupe) throw new Error(`experiment_already_registered:${exp.experiment_key}`);
      mem.push(record);
      return record;
    }
    try {
      await pool.query(
        `INSERT INTO va_rsi_experiments
           (workspace_id, project_id, experiment_key, cadence, cell_key, service_key, tactic_family,
            hypothesis, forecast_json, win_criterion_json, kill_criterion_json, kill_action_json,
            holdout_json, method_json, status, registered_at, due_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered', ?, ?)`,
        [
          scope.workspaceId, scope.projectId, exp.experiment_key, exp.cadence || null, exp.cell_key || null,
          exp.service_key || null, exp.tactic_family || null, exp.hypothesis,
          JSON.stringify(exp.forecast), JSON.stringify(exp.win_criterion), JSON.stringify(exp.kill_criterion),
          exp.kill_action ? JSON.stringify(exp.kill_action) : null,
          JSON.stringify(exp.holdout_cells), JSON.stringify(exp.method), now,
          exp.due_at ? new Date(exp.due_at) : null,
        ]
      );
    } catch (err) {
      if (err && (err.code === 'ER_DUP_ENTRY' || /Duplicate entry/.test(String(err.message)))) {
        throw new Error(`experiment_already_registered:${exp.experiment_key}`);
      }
      throw err;
    }
    return record;
  }

  async function get(scope, experimentKey) {
    if (inMemory) {
      return mem.find((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && r.experiment_key === experimentKey) || null;
    }
    const [rows] = await pool.query(
      'SELECT * FROM va_rsi_experiments WHERE workspace_id = ? AND project_id = ? AND experiment_key = ?',
      [scope.workspaceId, scope.projectId, experimentKey]
    );
    return rows[0] || null;
  }

  async function list(scope, { status = null } = {}) {
    if (inMemory) {
      return mem.filter((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && (!status || r.status === status));
    }
    const params = [scope.workspaceId, scope.projectId];
    let sql = 'SELECT * FROM va_rsi_experiments WHERE workspace_id = ? AND project_id = ?';
    if (status) { sql += ' AND status = ?'; params.push(status); }
    sql += ' ORDER BY id ASC';
    const [rows] = await pool.query(sql, params);
    return rows;
  }

  // The ONLY mutation after registration: append the grade, exactly once.
  async function appendGrade(scope, experimentKey, grade, now = new Date()) {
    if (!grade || !grade.verdict) throw new Error('grade_verdict_required');
    if (inMemory) {
      const idx = mem.findIndex((r) => r.workspace_id === scope.workspaceId && r.project_id === scope.projectId && r.experiment_key === experimentKey);
      if (idx === -1) throw new Error(`experiment_not_found:${experimentKey}`);
      if (mem[idx].grade) throw new Error(`experiment_already_graded:${experimentKey}`);
      const updated = deepFreeze({
        ...mem[idx],
        status: 'graded',
        grade: deepFreeze({ ...structuredClone(grade), graded_at: grade.graded_at || now.toISOString() }),
      });
      mem[idx] = updated;
      return updated;
    }
    const [res] = await pool.query(
      `UPDATE va_rsi_experiments SET status = 'graded', grade = ?, grade_json = ?, graded_at = ?
        WHERE workspace_id = ? AND project_id = ? AND experiment_key = ? AND grade IS NULL`,
      [grade.verdict, JSON.stringify(grade), grade.graded_at ? new Date(grade.graded_at) : now, scope.workspaceId, scope.projectId, experimentKey]
    );
    if (!res || res.affectedRows === 0) {
      const existing = await get(scope, experimentKey);
      if (!existing) throw new Error(`experiment_not_found:${experimentKey}`);
      throw new Error(`experiment_already_graded:${experimentKey}`);
    }
    return get(scope, experimentKey);
  }

  // NOTE: no updateForecast / updateCriteria here on purpose. A forecast
  // that can be edited after results arrive is not a forecast.
  return { register, get, list, appendGrade };
}

// ---------------------------------------------------------------------------
// Keep/Kill grading (spec §3 Steps 6–7). Graded ONLY against the
// pre-registered criteria, with holdout context reported alongside.
// ---------------------------------------------------------------------------
export function gradeExperiment(exp, measurement = {}) {
  const {
    diagnostic_delta = 0,
    primary_delta = 0,
    holdout_diagnostic_delta = 0,
    holdout_contaminated = false,
  } = measurement;

  if (holdout_contaminated) {
    return {
      verdict: 'unproven',
      reason: 'holdout_contaminated',
      finding_type: 'holdout_contamination',
      detail: 'Holdout cell was touched by other work; the experiment is voided and must be re-registered, not salvaged.',
    };
  }
  // Holdout moved (nearly) as much as the test cell in the same direction:
  // the honest verdict is that the movement is not attributable to us.
  if (diagnostic_delta !== 0
    && Math.sign(holdout_diagnostic_delta) === Math.sign(diagnostic_delta)
    && Math.abs(holdout_diagnostic_delta) >= 0.8 * Math.abs(diagnostic_delta)) {
    return {
      verdict: 'unproven',
      reason: 'not_attributable',
      detail: 'Holdout cells moved the same as test cells (seasonality, storms, market) — movement not attributable to this experiment.',
    };
  }
  const win = exp.win_criterion || {};
  const kill = exp.kill_criterion || {};
  // Kill is a verdict on the tactic's own measure: the diagnostic failed.
  // A flat primary metric on its own never kills (and never keeps — see the
  // anti-Goodhart branch below); it makes the experiment unproven.
  const killDiag = kill.diagnostic_at_most != null && diagnostic_delta <= kill.diagnostic_at_most;
  const killPrimaryOnly = kill.diagnostic_at_most == null && kill.primary_at_most != null && primary_delta <= kill.primary_at_most;
  if (killDiag || killPrimaryOnly) {
    return {
      verdict: 'kill',
      reason: 'kill_criterion_met',
      finding_type: 'rsi_kill_recommended',
      kill_action: exp.kill_action || null,
    };
  }
  const diagOk = win.diagnostic_at_least == null || diagnostic_delta >= win.diagnostic_at_least;
  const primOk = win.primary_at_least == null || primary_delta >= win.primary_at_least;
  if (diagOk && primOk && (win.diagnostic_at_least != null || win.primary_at_least != null)) {
    return { verdict: 'keep', reason: 'win_criterion_met' };
  }
  // Anti-Goodhart: a diagnostic win while the primary metric is flat/down
  // can never be a keep on the diagnostic alone (spec §2.4).
  if (win.diagnostic_at_least != null && diagnostic_delta >= win.diagnostic_at_least
    && win.primary_at_least != null && primary_delta < win.primary_at_least) {
    return {
      verdict: 'unproven',
      reason: 'primary_metric_flat: diagnostic improved but measured calls/jobs did not — cannot keep on the diagnostic alone',
    };
  }
  return { verdict: 'unproven', reason: 'criteria_not_met' };
}

// ---------------------------------------------------------------------------
// Quarterly self-grade (spec §7). Computed from the prediction log and
// ledger only. Pilot targets are "to be measured at pilot" — this function
// reports measures and health warnings; it does not set its own targets.
// ---------------------------------------------------------------------------
export function computeQuarterGrade(records = [], { priorGrades = [] } = {}) {
  const graded = records.length;
  const keeps = records.filter((r) => r.verdict === 'keep').length;
  const kills = records.filter((r) => r.verdict === 'kill').length;
  const unproven = records.filter((r) => r.verdict === 'unproven').length;

  const calib = records.filter((r) => r.calibration_error != null);
  const calibration = {
    n: calib.length,
    hit_rate: calib.length ? calib.filter((r) => r.forecast_hit).length / calib.length : null,
    mean_abs_error: calib.length ? calib.reduce((a, r) => a + Number(r.calibration_error), 0) / calib.length : null,
  };

  const reported = records.filter((r) => r.holdout_reported).length;
  const holdout_honesty = {
    reported_pct: graded ? reported / graded : null,
    not_attributable_count: records.filter((r) => r.reason === 'not_attributable').length,
  };

  const diagSum = records.reduce((a, r) => a + (Number(r.diagnostic_delta) || 0), 0);
  const primSum = records.reduce((a, r) => a + (Number(r.primary_delta) || 0), 0);
  const goodhart_flag = graded > 0 && diagSum > 0 && primSum < 0;

  const warnings = [];
  if (graded > 0 && kills === 0) warnings.push('zero_kills');
  if (calibration.mean_abs_error != null && priorGrades.length >= 2) {
    const last2 = priorGrades.slice(-2).map((g) => g?.calibration?.mean_abs_error);
    if (last2.every((v) => v != null && calibration.mean_abs_error > v)) {
      warnings.push('calibration_worsening');
    }
  }

  const headline = goodhart_flag
    ? 'Goodhart audit: diagnostics rose while the primary metric (calls → jobs → margin) fell this quarter — the loop is producing scoreboard movement, not business movement.'
    : 'Self-grade computed from the prediction log and ledger only.';

  return {
    finding_type: 'rsi_calibration_grade',
    experiments_graded: graded,
    keeps,
    kills,
    unproven,
    kill_rate: graded ? kills / graded : null,
    attribution_rate: graded ? (keeps + kills) / graded : null,
    calibration,
    holdout_honesty,
    goodhart_flag,
    headline,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// The scan (Sense step for the registry itself). Reads this project's own
// experiment records (workspace + project scoped) and files: forecasts that
// have come due ungraded, and instrumentation gaps — most importantly the
// standing daily truth that until call tracking is live, every call-derived
// claim is labelled "unproven" (spec §4.1). A missing store degrades to a
// single instrumentation_gap finding; the scan never invents data.
// ---------------------------------------------------------------------------
export async function scanRsiSeoAeo(pool, scope, { now = new Date(), instrumentation = {} } = {}) {
  const findings = [];
  const add = (check_key, severity, finding_key, title, detail) => findings.push({ check_key, severity, finding_key, title, detail });

  let experiments = null;
  try {
    const [rows] = await pool.query(
      `SELECT experiment_key, status, due_at, tactic_family FROM va_rsi_experiments
        WHERE workspace_id = ? AND project_id = ? ORDER BY id ASC`,
      [scope.workspaceId, scope.projectId]
    );
    experiments = rows;
  } catch {
    add('instrumentation_gap', 'warn', 'rsi:experiments-store-unavailable',
      'RSI experiment store is not available — experiment and forecast claims are unproven until it is.',
      { source: 'va_rsi_experiments', status: 'not_available', reason: 'query_failed' });
  }

  if (Array.isArray(experiments)) {
    for (const exp of experiments) {
      if (exp.status === 'graded' || !exp.due_at) continue;
      const due = new Date(exp.due_at);
      if (Number.isNaN(due.getTime()) || due > now) continue;
      const overdueDays = Math.floor((now.getTime() - due.getTime()) / 86400000);
      add('rsi_forecast_due', overdueDays > 7 ? 'warn' : 'info', `rsi:forecast-due:${exp.experiment_key}`,
        `Forecast due: experiment ${exp.experiment_key} (${exp.tactic_family || 'uncategorised'}) came due ${overdueDays}d ago and is ungraded.`,
        { experiment_key: exp.experiment_key, due_at: String(exp.due_at), overdue_days: overdueDays, source: 'va_rsi_experiments (workspace + project scoped)' });
    }
  }

  if (instrumentation.callTracking !== 'live') {
    add('instrumentation_gap', 'warn', 'rsi:call-tracking-unproven',
      'Instrumentation unproven: call tracking is not live, so call-derived claims are labelled "unproven" until it is.',
      { source: 'rankhub_call_tracking', status: instrumentation.callTracking || 'not_available', effect: 'primary metric (calls) cannot be measured; rankings remain diagnostics only' });
  }

  return findings;
}
