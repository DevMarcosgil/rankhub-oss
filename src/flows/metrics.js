// RankHub Flows Wave 14: Prometheus-Compatible Metrics Exposition
// Emits text/plain; version=0.0.4 metrics for enterprise observability without external deps.

function escLabel(val) {
  return String(val ?? 'unknown').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

export function renderPrometheusMetrics({
  workflows = [],
  executions = [],
  approvals = [],
  dlqEntries = [],
  queueStats = { active: 0, maxConcurrency: 4, queued: 0 },
  eventCount = 0,
} = {}) {
  const wfByStatus = new Map();
  for (const wf of workflows) {
    const s = wf.status || 'draft';
    wfByStatus.set(s, (wfByStatus.get(s) || 0) + 1);
  }

  const execByStatus = new Map();
  let totalDuration = 0;
  let durationCount = 0;
  for (const ex of executions) {
    const s = ex.status || 'unknown';
    execByStatus.set(s, (execByStatus.get(s) || 0) + 1);
    if (typeof ex.duration_ms === 'number' && Number.isFinite(ex.duration_ms)) {
      totalDuration += ex.duration_ms;
      durationCount += 1;
    }
  }

  const avgDurationMs = durationCount > 0 ? Number((totalDuration / durationCount).toFixed(2)) : 0;

  const lines = [
    '# HELP rankhub_flows_workflows_total Total workflows grouped by status',
    '# TYPE rankhub_flows_workflows_total gauge',
  ];
  if (wfByStatus.size === 0) {
    lines.push('rankhub_flows_workflows_total{status="draft"} 0');
  } else {
    for (const [status, count] of wfByStatus.entries()) {
      lines.push(`rankhub_flows_workflows_total{status="${escLabel(status)}"} ${count}`);
    }
  }

  lines.push(
    '# HELP rankhub_flows_executions_total Total workflow executions grouped by status',
    '# TYPE rankhub_flows_executions_total counter',
  );
  if (execByStatus.size === 0) {
    lines.push('rankhub_flows_executions_total{status="succeeded"} 0');
  } else {
    for (const [status, count] of execByStatus.entries()) {
      lines.push(`rankhub_flows_executions_total{status="${escLabel(status)}"} ${count}`);
    }
  }

  lines.push(
    '# HELP rankhub_flows_approvals_pending Pending 1-tap human approvals',
    '# TYPE rankhub_flows_approvals_pending gauge',
    `rankhub_flows_approvals_pending ${approvals.length}`,
    '# HELP rankhub_flows_dlq_depth Dead-letter queue entries awaiting replay',
    '# TYPE rankhub_flows_dlq_depth gauge',
    `rankhub_flows_dlq_depth ${dlqEntries.length}`,
    '# HELP rankhub_flows_queue_active_jobs Currently executing jobs in worker pool',
    '# TYPE rankhub_flows_queue_active_jobs gauge',
    `rankhub_flows_queue_active_jobs ${Number(queueStats?.active ?? 0)}`,
    '# HELP rankhub_flows_queue_max_concurrency Configured worker pool concurrency limit',
    '# TYPE rankhub_flows_queue_max_concurrency gauge',
    `rankhub_flows_queue_max_concurrency ${Number(queueStats?.maxConcurrency ?? 4)}`,
    '# HELP rankhub_flows_avg_duration_ms Average execution duration in milliseconds',
    '# TYPE rankhub_flows_avg_duration_ms gauge',
    `rankhub_flows_avg_duration_ms ${avgDurationMs}`,
    '# HELP rankhub_flows_events_buffered Recent events in scoped telemetry ring buffer',
    '# TYPE rankhub_flows_events_buffered gauge',
    `rankhub_flows_events_buffered ${Number(eventCount ?? 0)}`,
    '',
  );

  return lines.join('\n');
}
