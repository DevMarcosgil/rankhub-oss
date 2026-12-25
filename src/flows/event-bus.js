// Scoped In-Process Execution Event Bus & Ring Buffer for RankHub Flows
// Powers real-time telemetry feeds (/api/flows/events/recent) without requiring Redis.

export function createFlowEventBus({ maxPerScope = 200 } = {}) {
  const buffers = new Map();
  const listeners = new Set();

  function scopeKey(scope) {
    return `${scope?.workspaceId ?? 0}:${scope?.projectId ?? 0}`;
  }

  function emit(scope, eventType, payload = {}) {
    const evt = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      type: String(eventType),
      workspace_id: scope?.workspaceId ?? null,
      project_id: scope?.projectId ?? null,
      timestamp: new Date().toISOString(),
      payload,
    };
    const key = scopeKey(scope);
    if (!buffers.has(key)) buffers.set(key, []);
    const buf = buffers.get(key);
    buf.push(evt);
    if (buf.length > maxPerScope) buf.shift();
    for (const fn of listeners) {
      try { fn(evt); } catch { /* isolate listener errors */ }
    }
    return evt;
  }

  function listRecent(scope, limit = 50) {
    const buf = buffers.get(scopeKey(scope)) || [];
    const n = Math.min(Math.max(Number(limit) || 50, 1), maxPerScope);
    return buf.slice(-n).reverse();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return { emit, listRecent, subscribe };
}
