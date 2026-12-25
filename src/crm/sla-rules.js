// Response-time SLA rules for the inbox (GHL parity lane 2, GHL-043). Pure: no database, no clock, so the
// edge cases (exactly on the line, nothing awaiting, SLA off) are unit-testable.
//
// A thread is "awaiting a reply" from its first customer message that has no staff reply after it. A reply is an
// outbound message that really went out (sent, sending, or logged from the staff member's own mail). Drafts, blocked
// and queued messages, and internal notes do not answer anyone.

export const REPLY_STATUSES = ['sent', 'sending', 'logged'];
export const MAX_TARGET_MINUTES = 10080; // one week
export const DEFAULT_SLA = Object.freeze({ enabled: false, first_response_minutes: 60, due_soon_minutes: 15 });

const truthy = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);

// Returns { value } or { error }. Missing fields keep `current` (or the defaults).
export function normalizeSla(input, current = DEFAULT_SLA) {
  const enabled = input.enabled === undefined ? !!current.enabled : truthy(input.enabled);
  const target = input.first_response_minutes === undefined || input.first_response_minutes === '' ? Number(current.first_response_minutes) : Number(input.first_response_minutes);
  const soon = input.due_soon_minutes === undefined || input.due_soon_minutes === '' ? Number(current.due_soon_minutes) : Number(input.due_soon_minutes);
  if (!Number.isInteger(target) || target < 1 || target > MAX_TARGET_MINUTES) return { error: `Target first-response time is 1 to ${MAX_TARGET_MINUTES} minutes` };
  if (!Number.isInteger(soon) || soon < 0 || soon >= target) return { error: 'The "due soon" window must be 0 or more minutes and shorter than the target' };
  return { value: { enabled, first_response_minutes: target, due_soon_minutes: soon } };
}

// ageSeconds = how long the oldest unanswered customer message has been waiting (null = nothing awaiting).
// Returns null (no SLA to show) or { state: 'on_track' | 'due_soon' | 'overdue', minutes_left }.
export function slaState(ageSeconds, sla) {
  if (!sla || !sla.enabled || ageSeconds == null || !Number.isFinite(Number(ageSeconds))) return null;
  const age = Math.max(0, Number(ageSeconds));
  const target = Number(sla.first_response_minutes) * 60;
  const warn = Number(sla.due_soon_minutes) * 60;
  const left = Math.ceil((target - age) / 60);
  if (age >= target) return { state: 'overdue', minutes_left: left };
  if (age >= target - warn) return { state: 'due_soon', minutes_left: left };
  return { state: 'on_track', minutes_left: left };
}

// SQL for "seconds the oldest unanswered customer message has waited" for conversation alias `v`.
// Every table in it is filtered by workspace_id.
export const AWAITING_AGE_SQL = `(SELECT TIMESTAMPDIFF(SECOND, MIN(mi.created_at), CURRENT_TIMESTAMP(3)) FROM crm_messages mi
  WHERE mi.workspace_id=v.workspace_id AND mi.conversation_id=v.id AND mi.direction='inbound'
  AND mi.id > COALESCE((SELECT MAX(mo.id) FROM crm_messages mo WHERE mo.workspace_id=v.workspace_id AND mo.conversation_id=v.id AND mo.direction='outbound' AND mo.status IN ('sent','sending','logged')), 0))`;

// SQL fragment (no parameters) for the sla filter, or '' for none.
export function slaFilterSql(sla, which) {
  if (!sla || !sla.enabled) return which ? ' AND 1=0' : '';
  const target = Number(sla.first_response_minutes) * 60;
  const soonFrom = target - Number(sla.due_soon_minutes) * 60;
  if (which === 'overdue') return ` AND ${AWAITING_AGE_SQL} >= ${target}`;
  if (which === 'due_soon') return ` AND ${AWAITING_AGE_SQL} >= ${soonFrom} AND ${AWAITING_AGE_SQL} < ${target}`;
  return '';
}

const ms = (v) => (v instanceof Date ? v.getTime() : new Date(v).getTime());

// rows: { conversation_id, id, direction, status, at } for inbound and outbound messages, any order.
// Walks each conversation in id order. Returns { responses: [{ conversation_id, inbound_at, responded_at, seconds }],
// open: [{ conversation_id, awaiting_since }] }.
export function pairResponses(rows) {
  const byConv = new Map();
  for (const r of rows) { if (!byConv.has(r.conversation_id)) byConv.set(r.conversation_id, []); byConv.get(r.conversation_id).push(r); }
  const responses = []; const open = [];
  for (const [conversation_id, list] of byConv) {
    list.sort((a, b) => Number(a.id) - Number(b.id));
    let awaiting = null;
    for (const m of list) {
      if (m.direction === 'inbound') { if (awaiting == null) awaiting = ms(m.at); }
      else if (m.direction === 'outbound' && REPLY_STATUSES.includes(m.status) && awaiting != null) {
        const done = ms(m.at);
        responses.push({ conversation_id, inbound_at: awaiting, responded_at: done, seconds: Math.max(0, Math.round((done - awaiting) / 1000)) });
        awaiting = null;
      }
    }
    if (awaiting != null) open.push({ conversation_id, awaiting_since: awaiting });
  }
  return { responses, open };
}

// The SLA overview numbers. openAges = seconds waited by each currently unanswered thread.
export function summarize(responses, openAges, sla) {
  const secs = responses.map((r) => r.seconds).sort((a, b) => a - b);
  const n = secs.length;
  const avg = n ? Math.round(secs.reduce((a, b) => a + b, 0) / n) : null;
  const median = n ? (n % 2 ? secs[(n - 1) / 2] : Math.round((secs[n / 2 - 1] + secs[n / 2]) / 2)) : null;
  const out = { responded: n, avg_seconds: avg, median_seconds: median, within_target: null, within_target_pct: null, open_overdue: 0, open_due_soon: 0, open_on_track: 0, awaiting: openAges.length };
  if (sla && sla.enabled) {
    const target = Number(sla.first_response_minutes) * 60;
    out.within_target = secs.filter((s) => s <= target).length;
    out.within_target_pct = n ? Math.round((out.within_target / n) * 100) : null;
    for (const age of openAges) {
      const st = slaState(age, sla).state;
      if (st === 'overdue') out.open_overdue++; else if (st === 'due_soon') out.open_due_soon++; else out.open_on_track++;
    }
  }
  return out;
}

export function humanDuration(seconds) {
  if (seconds == null) return 'n/a';
  const s = Math.round(Number(seconds));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 120) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} d`;
}
