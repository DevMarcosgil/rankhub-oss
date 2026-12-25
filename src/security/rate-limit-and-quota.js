/**
 * RankHub Pre-Launch Security Hardening — Multi-Tenant Sliding-Window Rate Limiter & Quota Guard.
 */

export function createTenantRateLimiter({
  maxBuckets = 50_000,
} = {}) {
  const buckets = new Map();

  function pruneIfNeeded(nowMs) {
    if (buckets.size <= maxBuckets) return;
    for (const [k, entry] of buckets) {
      if (entry.resetAtMs <= nowMs) {
        buckets.delete(k);
      }
      if (buckets.size <= maxBuckets * 0.8) break;
    }
    while (buckets.size > maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      buckets.delete(oldestKey);
    }
  }

  return {
    consume({ key, limit, windowMs, cost = 1, nowMs = Date.now() }) {
      if (!key || limit <= 0 || windowMs <= 0) {
        return { allowed: false, remaining: 0, retryAfterSec: 1 };
      }
      pruneIfNeeded(nowMs);

      let entry = buckets.get(key);
      if (!entry || entry.resetAtMs <= nowMs) {
        entry = { count: 0, resetAtMs: nowMs + windowMs };
      }

      if (entry.count + cost > limit) {
        const retryAfterSec = Math.max(1, Math.ceil((entry.resetAtMs - nowMs) / 1000));
        buckets.set(key, entry);
        return { allowed: false, remaining: 0, retryAfterSec };
      }

      entry.count += cost;
      buckets.set(key, entry);
      return {
        allowed: true,
        remaining: Math.max(0, limit - entry.count),
        retryAfterSec: 0,
      };
    },

    size() {
      return buckets.size;
    },
  };
}
