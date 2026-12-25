// Trigger filters added by GHL parity W4.1 (workflow triggers, filters and actions). Pure: no database, no clock, no imports.
// src/crm/workflows.js matches() and dispatch() call these; test/crm.workflow-w4-1.pure.test.js runs them directly.
//
//   text filters      `x_contains` (case-insensitive, "a|b" = any of them) and `x_is` (the whole text equals, any of "a|b") read payload field x
//   yes / no filters  has_attachment, new_conversation, terms_accepted: 1 / yes / true / on, or 0 / no / false / off
//   db filters        read the database in dispatch (the contact's tags, the workflows the contact is in, the calendar's type, who made the change)

export const BOOL_FILTERS = new Set(['has_attachment', 'new_conversation', 'terms_accepted']);
// Evaluated against the database by workflow-w41.js dbFilters(); matches() skips them.
export const DB_FILTERS = ['in_workflow', 'not_in_workflow', 'has_tag', 'not_has_tag', 'modified_by', 'event_type', 'scenario', 'calendar_group'];
const DB_SET = new Set(DB_FILTERS);
export const isDbFilter = (k) => DB_SET.has(k);

const YES = new Set(['1', 'yes', 'true', 'on', 'y']);
const NO = new Set(['0', 'no', 'false', 'off', 'n']);
// true, false, or null when the value says neither (a blank terms flag: the form has no such question).
export function boolish(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  const s = String(v ?? '').trim().toLowerCase();
  return YES.has(s) ? true : NO.has(s) ? false : null;
}
const alts = (v) => String(v ?? '').split('|').map((a) => a.trim().toLowerCase()).filter(Boolean);
// `x_contains`: the payload text includes any alternative.
export function textContains(have, filter) {
  const list = alts(filter);
  if (!list.length) return true;
  const hay = String(have ?? '').toLowerCase();
  return list.some((a) => hay.includes(a));
}
// `x_is`: the payload text, trimmed and case-folded, equals any alternative.
export function textIs(have, filter) {
  const list = alts(filter);
  if (!list.length) return true;
  const hay = String(have ?? '').trim().toLowerCase();
  return list.includes(hay);
}
// One filter the pure matcher owns. Returns true / false, or undefined when matches() should handle the key itself.
export function pureFilter(k, v, payload) {
  if (isDbFilter(k)) return true;
  if (BOOL_FILTERS.has(k)) { const want = boolish(v); return want == null ? true : boolish(payload?.[k]) === want; }
  if (k.endsWith('_is')) return textIs(payload?.[k.slice(0, -3)], v);
  return undefined;
}

// The terms-and-conditions flag of one form submission: '1' when the form has a checkbox question about terms, conditions, consent or
// agreeing and the visitor ticked it, '0' when they did not, '' when the form asks no such question.
const TERMS_LABEL = /terms|conditions|consent|agree|privacy/i;
export function termsFlag(fields, answers) {
  const f = (Array.isArray(fields) ? fields : []).filter((x) => x && (x.type === 'consent' || (x.type === 'checkbox' && TERMS_LABEL.test(String(x.label || '')))));
  if (!f.length) return '';
  return f.every((x) => answers?.[x.key] === true) ? '1' : '0';
}

// What each trigger can be narrowed by, added to TRIGGER_FILTERS (existing keys are extended, never replaced).
export const W41_FILTERS = {
  customer_replied: ['body_contains', 'body_is', 'subject_contains', 'has_attachment', 'new_conversation'],
  user_replied: ['channel', 'user_id', 'body_contains'],
  appointment_booked: ['calendar_id', 'event_type', 'scenario'],
  appointment_status: ['modified_by', 'event_type', 'scenario'],
  form_submitted: ['terms_accepted'], survey_submitted: ['terms_accepted'], quiz_submitted: ['terms_accepted'],
  shopify_order_placed: ['total_cents_min', 'items_contains', 'shop'],
  task_reminder: [],
};
export function extendFilters(table, extra = W41_FILTERS) {
  for (const [key, list] of Object.entries(extra)) table[key] = [...new Set([...(table[key] || []), ...list])];
  return table;
}
// Every contact-based trigger can also be narrowed by the contact's tags and the workflows the contact is in (D-A3-043).
export const EVERY_TRIGGER_FILTERS = ['in_workflow', 'not_in_workflow', 'has_tag', 'not_has_tag'];
export function extendAll(table, triggerKeys, skip = ['scheduler']) {
  for (const k of triggerKeys) if (!skip.includes(k)) table[k] = [...new Set([...(table[k] || []), ...EVERY_TRIGGER_FILTERS])];
  return table;
}

// Pure part of the scenario filter: which scenario names an appointment event belongs to.
// ev: { type: 'appointment_booked' | 'appointment_status', status, rebooked (bool), recurring (bool) }
export function scenariosOf(ev) {
  const out = new Set();
  if (ev.type === 'appointment_booked') { out.add(ev.rebooked ? 'rebooked' : 'new'); }
  if (ev.type === 'appointment_status') {
    if (ev.status === 'cancelled') out.add('cancelled');
    else if (ev.status === 'rescheduled') out.add('rescheduled');
    else if (ev.status) out.add(String(ev.status));
  }
  if (ev.recurring) out.add('recurring');
  return out;
}
// modified_by: user (any signed-in person), user:<id>, api (an API key), hook (an inbound hook), system (the customer's own link,
// a workflow or a scheduled job). `actor` is the event's recorded actor, e.g. "user:7", "key:3", "hook:9", "system".
export function modifiedByOk(filter, actor) {
  const a = String(actor || 'system');
  return alts(filter).some((w) => (w === 'user' ? a.startsWith('user:') : w === 'api' ? a.startsWith('key:') : w === 'hook' ? a.startsWith('hook:') : w === a.toLowerCase()));
}
