// Activation events (Referral pilot Phase A, Dec 26, 2026): the hosted funnel's
// first-occurrence stamps per workspace —
//   signup      the workspace was created (src/auth.js createWorkspaceWithOwner)
//   first_file  the first file landed in the Brain (src/harness/brain/documents.js createDocument)
//   first_run   the first Flows execution was recorded (src/flows/flow-store.js recordExecution)
//   paid        the first successful subscription payment (src/billing.js applyBillingEvent)
// First occurrence is the whole semantics: workspace_activation_events has
// PRIMARY KEY (workspace_id, event_key) and every stamp is an INSERT IGNORE, so
// the earliest timestamp stands and re-stamping is a no-op. Stamps are
// best-effort by design — a funnel stamp must never break signup, billing, a
// flow run or an ingest — so stampActivationEvent swallows its own errors.
import { one, q } from './db.js';

export const ACTIVATION_EVENTS = ['signup', 'first_file', 'first_run', 'paid'];
const EVENT_SET = new Set(ACTIVATION_EVENTS);

export async function stampActivationEvent(workspaceId, eventKey) {
  const ws = Number(workspaceId);
  if (!Number.isSafeInteger(ws) || ws <= 0 || !EVENT_SET.has(eventKey)) return false;
  try {
    const r = await q('INSERT IGNORE INTO workspace_activation_events (workspace_id, event_key) VALUES (?, ?)', [ws, eventKey]);
    return (r?.affectedRows || 0) > 0;
  } catch { return false; }
}

// One workspace's funnel: every event key, stamped or not, in funnel order.
export async function activationFunnelFor(workspaceId) {
  const ws = Number(workspaceId);
  const rows = Number.isSafeInteger(ws) && ws > 0
    ? await q('SELECT event_key, occurred_at FROM workspace_activation_events WHERE workspace_id = ?', [ws])
    : [];
  const at = new Map(rows.map((r) => [r.event_key, r.occurred_at]));
  return {
    workspace_id: Number.isSafeInteger(ws) ? ws : null,
    events: ACTIVATION_EVENTS.map((key) => ({ key, occurred_at: at.get(key) || null })),
    reached: ACTIVATION_EVENTS.filter((key) => at.has(key)),
  };
}

// The launch scoreboard read: recent workspaces with their funnel stamps, plus
// per-event totals across every stamped workspace. Platform-level data — the
// harness/activation-funnel tool gates who may see it (workspace 1 or an owner
// session); this function only shapes the rows.
export async function activationScoreboard({ limit = 50 } = {}) {
  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
  const stamped = await q('SELECT workspace_id, event_key FROM workspace_activation_events');
  const counts = Object.fromEntries(ACTIVATION_EVENTS.map((key) => [key, 0]));
  for (const r of stamped) if (EVENT_SET.has(r.event_key)) counts[r.event_key] += 1;
  const rows = await q(
    `SELECT w.id AS workspace_id, w.name, w.plan, w.created_at
       FROM workspaces w ORDER BY w.id DESC LIMIT ${lim}`).catch(() => []);
  // Per-workspace event detail comes from one grouped read so timestamps stay exact.
  const ids = rows.map((r) => Number(r.workspace_id)).filter(Boolean);
  const stamps = ids.length
    ? await q(`SELECT workspace_id, event_key, occurred_at FROM workspace_activation_events WHERE workspace_id IN (${ids.map(() => '?').join(',')})`, ids)
    : [];
  const byWs = new Map();
  for (const s of stamps) {
    if (!byWs.has(Number(s.workspace_id))) byWs.set(Number(s.workspace_id), new Map());
    byWs.get(Number(s.workspace_id)).set(s.event_key, s.occurred_at);
  }
  return {
    counts,
    workspaces: rows.map((r) => {
      const at = byWs.get(Number(r.workspace_id)) || new Map();
      return {
        workspace_id: Number(r.workspace_id), name: r.name, plan: r.plan, created_at: r.created_at,
        events: ACTIVATION_EVENTS.map((key) => ({ key, occurred_at: at.get(key) || null })),
      };
    }),
  };
}

export async function activationEventRow(workspaceId, eventKey) {
  return one('SELECT workspace_id, event_key, occurred_at FROM workspace_activation_events WHERE workspace_id = ? AND event_key = ?',
    [Number(workspaceId), eventKey]);
}
