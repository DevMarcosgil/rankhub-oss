// In-memory cache for the two SEO-lane view models, keyed by tool, workspace, project and the feature flag.
// 15 minutes. Errors and needs-states are never cached, so a transient Google failure is retried on the next view.
// A refresh is limited to once a minute per project by consumeRateLimit (the caller does that check).

export const CACHE_TTL_MS = 15 * 60 * 1000;
const store = new Map();

export function viewKey(tool, workspaceId, projectId, flagOn = true) {
  return `${tool}|${workspaceId}|${projectId}|flag=${flagOn ? 'on' : 'off'}`;
}

export function cacheGet(key, now = Date.now()) {
  const hit = store.get(key);
  if (!hit) return null;
  if (now - hit.at > CACHE_TTL_MS) { store.delete(key); return null; }
  return hit;
}

export function cacheSet(key, vm, now = Date.now()) {
  store.set(key, { vm, at: now });
}

export function cacheClear() { store.clear(); }
