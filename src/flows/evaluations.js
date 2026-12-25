// RankHub Flows Evaluations Runner (n8n 2.28–2.32 Evaluations API parity)
// Runs a test dataset of { id?, input, expected_status?, expected_node?, expected_fields? } rows
// through a workflow in dry-run mode and scores pass/fail + accuracy before publishing.

import { executeWorkflow } from './engine.js';

function getDeep(obj, dotPath) {
  if (!obj || !dotPath) return undefined;
  return String(dotPath)
    .split('.')
    .reduce((acc, k) => (acc != null ? acc[k] : undefined), obj);
}

export async function runWorkflowEvaluation({
  workflow,
  dataset = [],
  scope = {},
  spineAdapters = null,
  env = process.env,
} = {}) {
  if (!Array.isArray(dataset) || dataset.length === 0) {
    return {
      total_cases: 0,
      passed_cases: 0,
      failed_cases: 0,
      pass_rate_pct: null,
      results: [],
    };
  }

  const results = [];
  let passed = 0;

  for (let i = 0; i < dataset.length; i += 1) {
    const row = dataset[i] || {};
    const caseId = row.id ?? `case_${i + 1}`;
    const exec = await executeWorkflow({
      workflow,
      input: row.input ?? {},
      scope,
      spineAdapters,
      env: { ...env, FLOWS_EXTERNAL_LIVE_ENABLED: '0' }, // Evaluations ALWAYS run dark
    });

    const checks = [];
    if (row.expected_status) {
      checks.push({
        check: 'status',
        expected: row.expected_status,
        actual: exec.status,
        ok: exec.status === row.expected_status,
      });
    }

    if (row.expected_node) {
      const nodeRuns = exec.run_data?.[row.expected_node];
      const ran = Array.isArray(nodeRuns) && nodeRuns.length > 0;
      checks.push({
        check: `node_ran:${row.expected_node}`,
        expected: true,
        actual: ran,
        ok: ran,
      });

      if (ran && row.expected_fields && typeof row.expected_fields === 'object') {
        const outJson = nodeRuns[nodeRuns.length - 1]?.outputs?.[0]?.[0]?.json || {};
        for (const [fieldPath, expectedVal] of Object.entries(row.expected_fields)) {
          const actualVal = getDeep(outJson, fieldPath);
          checks.push({
            check: `field:${row.expected_node}.${fieldPath}`,
            expected: expectedVal,
            actual: actualVal,
            ok: actualVal === expectedVal,
          });
        }
      }
    }

    const casePassed = checks.length === 0 ? exec.status !== 'failed' : checks.every((c) => c.ok);
    if (casePassed) passed += 1;

    results.push({
      case_id: caseId,
      passed: casePassed,
      execution_status: exec.status,
      duration_ms: exec.duration_ms,
      checks,
    });
  }

  return {
    total_cases: dataset.length,
    passed_cases: passed,
    failed_cases: dataset.length - passed,
    pass_rate_pct: Math.round((passed / dataset.length) * 100),
    results,
  };
}
