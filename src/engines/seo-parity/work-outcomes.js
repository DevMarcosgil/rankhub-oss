/**
 * M3 Outcome-Tracked Work Items (BEFORE / AFTER verification).
 * Extends weekly_tasks / audit_issue_tasks with source pointer, baseline,
 * check_after date, and measured outcome verdict.
 */

const LOWER_IS_BETTER = new Set([
  'position',
  'avg_position',
  'site_audit_errors',
  'site_audit_warnings',
  'lcp_ms',
  'cls',
  'inp_ms',
]);

/**
 * Evaluates a completed work item once its check_after window has passed.
 *
 * @param {{metric_key: string, baseline_value: number|null, check_after?: string|null}} item
 * @param {number|null} currentValue
 * @param {{now?: string|Date, minRelativeDelta?: number}} opts
 */
export function evaluateWorkOutcome(item, currentValue, opts = {}) {
  const { now = new Date(), minRelativeDelta = 0.05 } = opts;

  if (item.check_after && new Date(now).getTime() < new Date(item.check_after).getTime()) {
    return { ready: false, verdict: 'pending', delta: null };
  }

  const base = Number(item.baseline_value);
  const curr = Number(currentValue);
  if (!Number.isFinite(base) || !Number.isFinite(curr)) {
    return { ready: true, verdict: 'unknown', delta: null, outcome_value: null };
  }

  const lowerIsBetter = LOWER_IS_BETTER.has(item.metric_key);
  const rawDelta = curr - base;
  const improvement = lowerIsBetter ? -rawDelta : rawDelta;
  const threshold = Math.max(Math.abs(base) * minRelativeDelta, lowerIsBetter ? 1 : 0.5);

  let verdict = 'no_change';
  if (improvement >= threshold) verdict = 'moved';
  else if (improvement <= -threshold) verdict = 'worse';

  return {
    ready: true,
    verdict,
    delta: Number(rawDelta.toFixed(4)),
    outcome_value: Number(curr.toFixed(4)),
    outcome_at: new Date(now).toISOString(),
  };
}

/**
 * Creates standardized work-item payloads from new crawl errors or gap rows.
 */
export function buildWorkItemFromIssue(issue, { baselineErrors = 1, checkAfterDays = 14, now = new Date() } = {}) {
  const checkAfter = new Date(new Date(now).getTime() + checkAfterDays * 86400000).toISOString();
  return {
    source_type: 'issue',
    source_id: `${issue.rule_id}::${issue.url_key}`,
    title: `Fix ${issue.rule_id} on ${issue.url_key}`,
    target_url: issue.url_key,
    target_keyword: null,
    metric_key: 'site_audit_errors',
    baseline_value: baselineErrors,
    baseline_at: new Date(now).toISOString(),
    check_after: checkAfter,
    verdict: 'pending',
    status: 'open',
  };
}

export function buildWorkItemFromGap(gapRow, { checkAfterDays = 30, now = new Date() } = {}) {
  const checkAfter = new Date(new Date(now).getTime() + checkAfterDays * 86400000).toISOString();
  const verb = gapRow.action_kind === 'improve' ? 'Optimize' : 'Create page for';
  return {
    source_type: 'gap',
    source_id: `${gapRow.gap_run_ref || 'gap'}::${gapRow.keyword}`,
    title: `${verb} "${gapRow.keyword}"`,
    target_url: gapRow.closest_url || null,
    target_keyword: gapRow.keyword,
    metric_key: 'position',
    baseline_value: Number.isFinite(gapRow.current_position) ? gapRow.current_position : 100,
    baseline_at: new Date(now).toISOString(),
    check_after: checkAfter,
    verdict: 'pending',
    status: 'open',
  };
}
