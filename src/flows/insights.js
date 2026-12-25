// n8n 3.x Execution Insights & Analytics Aggregator for RankHub Flows
// Computes run totals, success/failure rates, average latency, estimated time saved,
// top failing nodes, and pending approval counts strictly within (workspace_id, project_id).

export function computeFlowInsights({ executions = [], approvals = [], minutesSavedPerRun = 4 } = {}) {
  const total = executions.length;
  let succeeded = 0;
  let failed = 0;
  let waitingApproval = 0;
  let totalDurationMs = 0;
  let measuredDurationCount = 0;
  const failingNodes = new Map();
  const byWorkflow = new Map();

  for (const ex of executions) {
    const st = String(ex.status || 'unknown');
    if (st === 'succeeded') succeeded++;
    else if (st === 'failed') failed++;
    else if (st === 'waiting_approval') waitingApproval++;

    if (ex.started_at && ex.finished_at) {
      const d = new Date(ex.finished_at).getTime() - new Date(ex.started_at).getTime();
      if (Number.isFinite(d) && d >= 0) {
        totalDurationMs += d;
        measuredDurationCount++;
      }
    }

    const wfId = ex.workflow_id ?? 'unknown';
    const cur = byWorkflow.get(wfId) || { workflow_id: wfId, total: 0, succeeded: 0, failed: 0 };
    cur.total++;
    if (st === 'succeeded') cur.succeeded++;
    if (st === 'failed') cur.failed++;
    byWorkflow.set(wfId, cur);

    const trace = typeof ex.node_trace_json === 'string'
      ? safeJson(ex.node_trace_json, {})
      : (ex.node_trace || {});
    for (const [nodeName, info] of Object.entries(trace)) {
      if (info && info.status === 'failed') {
        failingNodes.set(nodeName, (failingNodes.get(nodeName) || 0) + 1);
      }
    }
  }

  const pendingApprovals = approvals.filter((a) => a.status === 'pending').length;
  const successRate = total > 0 ? Number(((succeeded / total) * 100).toFixed(1)) : 0;
  const avgDurationMs = measuredDurationCount > 0 ? Math.round(totalDurationMs / measuredDurationCount) : 0;
  const estimatedMinutesSaved = succeeded * Math.max(0, Number(minutesSavedPerRun) || 0);

  return {
    total_executions: total,
    succeeded,
    failed,
    waiting_approval: waitingApproval,
    success_rate_pct: successRate,
    avg_duration_ms: avgDurationMs,
    estimated_minutes_saved: estimatedMinutesSaved,
    pending_approvals: pendingApprovals,
    top_failing_nodes: [...failingNodes.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([node, failures]) => ({ node, failures })),
    by_workflow: [...byWorkflow.values()].sort((a, b) => b.total - a.total),
  };
}

function safeJson(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
