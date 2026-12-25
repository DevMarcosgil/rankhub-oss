// n8n 3.x Queue Mode Worker Pool, Per-Workflow Rate Limiter & Dead-Letter Queue (DLQ)
// Enforces bounded concurrency, sliding-window rate limits, and captures failed jobs
// into a scoped DLQ for deterministic 1-click replay.

export function createQueueWorker({ maxConcurrency = 4, rateLimitPerMinute = 60 } = {}) {
  const queue = [];
  const dlq = new Map();
  const rateWindows = new Map(); // workflowId -> timestamps[]
  let activeCount = 0;
  let nextDlqId = 1;
  let peakConcurrency = 0;

  function checkRateLimit(workflowId) {
    const now = Date.now();
    const key = String(workflowId);
    const stamps = (rateWindows.get(key) || []).filter((ts) => now - ts < 60000);
    if (stamps.length >= rateLimitPerMinute) {
      rateWindows.set(key, stamps);
      return false;
    }
    stamps.push(now);
    rateWindows.set(key, stamps);
    return true;
  }

  function recordDlq(scope, { workflow_id, execution_id = null, error_message, payload = {} }) {
    const id = nextDlqId++;
    const rec = {
      id,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      workflow_id: Number(workflow_id),
      execution_id,
      error_message: String(error_message || 'unknown_error'),
      payload,
      attempts: 1,
      status: 'dead',
      created_at: new Date().toISOString(),
      replayed_at: null,
    };
    dlq.set(id, rec);
    return { ...rec };
  }

  function listDlq(scope) {
    return [...dlq.values()]
      .filter((d) => d.workspace_id === scope.workspaceId && d.project_id === scope.projectId)
      .sort((a, b) => b.id - a.id);
  }

  function getDlqItem(scope, dlqId) {
    const rec = dlq.get(Number(dlqId));
    if (!rec || rec.workspace_id !== scope.workspaceId || rec.project_id !== scope.projectId) return null;
    return rec;
  }

  async function drain() {
    while (activeCount < maxConcurrency && queue.length > 0) {
      const job = queue.shift();
      activeCount += 1;
      if (activeCount > peakConcurrency) peakConcurrency = activeCount;
      Promise.resolve()
        .then(() => job.run())
        .then((res) => job.resolve(res))
        .catch((err) => {
          const dlqRec = recordDlq(job.scope, {
            workflow_id: job.workflowId,
            error_message: err?.message || 'queued_job_failed',
            payload: job.payload,
          });
          job.resolve({ ok: false, queued_failed: true, dlq_item: dlqRec, error: err?.message || 'queued_job_failed' });
        })
        .finally(() => {
          activeCount -= 1;
          drain();
        });
    }
  }

  function enqueue({ scope, workflowId, payload = {}, priority = 0, run }) {
    if (!checkRateLimit(workflowId)) {
      const dlqRec = recordDlq(scope, {
        workflow_id: workflowId,
        error_message: 'rate_limit_exceeded',
        payload,
      });
      return Promise.resolve({ ok: false, rate_limited: true, dlq_item: dlqRec });
    }
    return new Promise((resolve) => {
      queue.push({ scope, workflowId, payload, priority: Number(priority) || 0, run, resolve });
      queue.sort((a, b) => b.priority - a.priority);
      drain();
    });
  }

  async function replayDlqItem(scope, dlqId, runner) {
    const rec = getDlqItem(scope, dlqId);
    if (!rec) return null;
    rec.attempts += 1;
    const result = await runner(rec);
    rec.status = 'replayed';
    rec.replayed_at = new Date().toISOString();
    return { dlq_item: { ...rec }, result };
  }

  function getStats() {
    return {
      max_concurrency: maxConcurrency,
      active_workers: activeCount,
      queued_jobs: queue.length,
      peak_concurrency: peakConcurrency,
      dlq_size: dlq.size,
    };
  }

  return {
    enqueue,
    recordDlq,
    listDlq,
    getDlqItem,
    replayDlqItem,
    getStats,
  };
}
