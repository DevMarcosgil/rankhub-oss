/**
 * threat-escalation.js
 * Bounded sliding-window risk scorer that aggregates IP-protection violations
 * per actor and escalates repeat offenders from 'allow' -> 'throttle' -> 'revoke_session'.
 */

export const SIGNAL_WEIGHTS = Object.freeze({
  canary_source_probe: 100,
  automated_cloner_blocked: 60,
  api_enumeration_probe: 50,
  crawl_velocity_exceeded: 45,
  source_leak_path_blocked: 40,
  blocked_debug_query: 35,
  proprietary_asset_blocked: 25,
});

export function createThreatEscalationEngine(options = {}) {
  const windowMs = Number(options.windowMs || 15 * 60_000);
  const throttleThreshold = Number(options.throttleThreshold || 80);
  const revokeThreshold = Number(options.revokeThreshold || 100);
  const maxActors = Number(options.maxActors || 5000);
  const onEscalate = typeof options.onEscalate === 'function' ? options.onEscalate : null;
  const actors = new Map();

  function prune(now) {
    if (actors.size <= maxActors) return;
    for (const [key, rec] of actors.entries()) {
      if (now - rec.updatedAt > windowMs) actors.delete(key);
    }
    while (actors.size > maxActors) {
      const oldest = actors.keys().next().value;
      actors.delete(oldest);
    }
  }

  return {
    recordSignal(actorKey, signalType, meta = {}) {
      const now = meta.now ?? Date.now();
      prune(now);

      let rec = actors.get(actorKey);
      if (!rec || now - rec.windowStart > windowMs) {
        rec = { windowStart: now, updatedAt: now, score: 0, signals: [] };
        actors.set(actorKey, rec);
      }

      const weight = SIGNAL_WEIGHTS[signalType] ?? 20;
      rec.score += weight;
      rec.updatedAt = now;
      rec.signals.push({ type: signalType, weight, at: now });
      if (rec.signals.length > 50) rec.signals.shift();

      let action = 'allow';
      if (rec.score >= revokeThreshold) action = 'revoke_session';
      else if (rec.score >= throttleThreshold) action = 'throttle';

      const decision = {
        actorKey,
        signalType,
        weight,
        score: rec.score,
        action,
        workspaceId: Number(meta.workspaceId || 0),
        projectId: Number(meta.projectId || 0),
        userId: meta.userId ?? null,
      };

      if (action !== 'allow' && onEscalate) {
        try { Promise.resolve(onEscalate(decision)).catch(() => {}); } catch {}
      }

      return decision;
    },

    getActorScore(actorKey, now = Date.now()) {
      const rec = actors.get(actorKey);
      if (!rec || now - rec.windowStart > windowMs) return 0;
      return rec.score;
    },

    size() {
      return actors.size;
    },
  };
}
