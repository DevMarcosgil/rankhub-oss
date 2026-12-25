// Harness Stage 5 — the approval queue read as a session (ladder V70/V278).
// Read-only. This module never decides, executes, or mutates an approval; it
// reads the queue the way an owner works it in one sitting:
//   - what is waiting, grouped by the tool that asked, oldest first;
//   - the attention budget (V70: the queue is designed for at most 5 waiting
//     items — over that, the session says so plainly instead of pretending
//     the flood is a list);
//   - what expires soon, and the DESIGNED no-decision path for every item
//     (V278): if nobody decides, the item expires at its TTL, nothing runs,
//     and the expiry is the recorded outcome — never a silent death;
//   - the last 7 days of outcomes, including how many items expired unacted
//     and the median time an owner took to decide.
// The decide/execute paths live in policy.js and are untouched by design.

import { listApprovals } from './policy.js';

export const ATTENTION_CAP = 5;
const DAY_MS = 24 * 3600 * 1000;

const ts = (v) => { const t = v ? new Date(v).getTime() : NaN; return Number.isFinite(t) ? t : null; };

function noDecisionPath(a) {
  return {
    expires_at: a.expires_at ?? null,
    on_expiry: 'expires_unacted',
    effect: 'If nobody decides, this action never runs. The expiry itself is the recorded outcome; the requester can queue it again.',
  };
}

export async function approvalSession(workspaceId, { projectId = null, now = Date.now() } = {}) {
  const pending = await listApprovals(workspaceId, { status: 'pending', projectId, limit: 200 });
  const recent = await listApprovals(workspaceId, { projectId, limit: 200 });

  const items = pending.map((a) => {
    const created = ts(a.created_at); const expires = ts(a.expires_at);
    return {
      id: a.id, tool: a.tool, action: a.action ?? null, tier: a.tier,
      project_id: a.project_id ?? null, reason: a.reason ?? '',
      requester_key_id: a.requester?.api_key_id ?? a.requester?.key_id ?? null,
      created_at: a.created_at ?? null, expires_at: a.expires_at ?? null,
      age_ms: created == null ? null : Math.max(0, now - created),
      expires_in_ms: expires == null ? null : expires - now,
      no_decision: noDecisionPath(a),
    };
  }).sort((x, y) => (ts(x.created_at) ?? 0) - (ts(y.created_at) ?? 0));

  const byTool = new Map();
  for (const it of items) {
    const g = byTool.get(it.tool) || { tool: it.tool, count: 0, ids: [], oldest_age_ms: 0 };
    g.count += 1; g.ids.push(it.id);
    if (it.age_ms != null && it.age_ms > g.oldest_age_ms) g.oldest_age_ms = it.age_ms;
    byTool.set(it.tool, g);
  }
  const groups = [...byTool.values()].sort((a, b) => b.count - a.count || b.oldest_age_ms - a.oldest_age_ms);

  // 'Expiring soon' means inside 4 hours — at the default 24h TTL a 24h
  // window would flag everything and signal nothing.
  const expiring = items.filter((i) => i.expires_in_ms != null && i.expires_in_ms >= 0 && i.expires_in_ms <= 4 * 3600 * 1000);

  const windowStart = now - 7 * DAY_MS;
  const inWindow = recent.filter((a) => {
    if (a.status === 'pending' || a.status === 'executing') return false;
    const decided = ts(a.decision?.at) ?? ts(a.created_at);
    return decided != null && decided >= windowStart;
  });
  const byStatus = {};
  const decisionTimes = [];
  for (const a of inWindow) {
    byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    const created = ts(a.created_at); const decided = ts(a.decision?.at);
    if (created != null && decided != null && decided >= created) decisionTimes.push(decided - created);
  }
  decisionTimes.sort((a, b) => a - b);
  const median = decisionTimes.length
    ? decisionTimes[Math.floor((decisionTimes.length - 1) / 2)] : null;

  return {
    generated_at: new Date(now).toISOString(),
    project_id: projectId == null ? null : Number(projectId),
    pending_count: items.length,
    attention: {
      cap: ATTENTION_CAP,
      within_cap: items.length <= ATTENTION_CAP,
      note: items.length <= ATTENTION_CAP
        ? 'The queue is within the attention budget — every waiting item can get a real decision in one sitting.'
        : `The queue is over the attention budget (${items.length} waiting, budget ${ATTENTION_CAP}). Items past the budget are the ones that die by expiry; decide, or let the no-decision path take them deliberately.`,
    },
    groups,
    items,
    expiring_soon: { window_hours: 4, count: expiring.length, ids: expiring.map((i) => i.id) },
    history_7d: {
      decided_total: inWindow.length,
      by_status: byStatus,
      expired_unacted: byStatus.expired || 0,
      median_time_to_decision_ms: median,
    },
    no_decision_default: 'expires_unacted — nothing runs without a decision; expiry is a recorded outcome, not a silent death.',
  };
}
