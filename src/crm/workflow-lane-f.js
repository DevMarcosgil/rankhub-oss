// src/crm/workflow-lane-f.js - CRM lane F (2026-11-13): workflow logic and data actions. Pure rules: no database, no network.
//   D-A3-036  Wait for a team member to reply (wait mode until_team_reply; resumes on the team_replied signal, else the timeout path)
//   D-A3-051  Router rules with a second check joined by AND / OR (r<n>_field2 / _op2 / _value2 / _join)
//   D-A3-050  Loop step (repeat the steps between it and a Go to over a number range or a short list, at most LOOP_MAX times)
//   GHL-548   Webhook delivery log (migration 461): one row per request the Custom Webhook step made, newest first
// Each behaviour is behind its own flag in config.crm (CRM_WORKFLOW_TEAM_REPLY_WAIT, CRM_WORKFLOW_ROUTER_GROUPS, CRM_WORKFLOW_LOOP,
// CRM_WEBHOOK_LOG), all default off. Nothing here sends a message, calls an outside service or uses AI.
import { config } from '../config.js';

export const lfOn = (key) => config.crm?.[key] === true;
export const TEAM_REPLY_EVENT = 'team_replied'; // its own wait signal: emitUserReplied (src/crm/workflow-w41.js) wakes it only for a person's reply (not Conversation AI or bulk SMS)

// ---------- Router groups (D-A3-051): each rule may carry a second check ----------
export const ROUTER_JOINS = ['and', 'or'];
export function routerGroupFields(n) {
  return [
    [`r${n}_join`, `Rule ${n}: second check joins with`, `select:${ROUTER_JOINS.join('|')}`],
    [`r${n}_field2`, `Rule ${n}: second check (same names as the first; empty = no second check)`, 'text'],
    [`r${n}_op2`, `Rule ${n}: second check is`, 'select:has|not_has|eq|neq|contains|empty|not_empty|gt|lt'],
    [`r${n}_value2`, `Rule ${n}: second check value`, 'text'],
  ];
}
// The second check of rule n as { field, op, value, join }, or null (flag off, or no field).
export function routerSecond(cfg = {}, n) {
  if (!lfOn('workflowRouterGroups')) return null;
  const field = String(cfg[`r${n}_field2`] ?? '').trim();
  if (!field) return null;
  return { field, op: String(cfg[`r${n}_op2`] || 'eq'), value: String(cfg[`r${n}_value2`] ?? ''), join: cfg[`r${n}_join`] === 'or' ? 'or' : 'and' };
}
// AND / OR of two already-evaluated checks. AND stops at a false first check, OR at a true one (the second is not read).
export async function joinChecks(first, second, join) {
  const a = await first();
  if (join === 'or' ? a : !a) return a;
  return !!(await second());
}

// ---------- Loop (D-A3-050) ----------
export const LOOP_MAX = 25; // iterations; the run's own step limit (MAX_SEQ) still ends a loop that never returns
export const LOOP_MODES = ['range', 'list'];
export function loopFields() {
  return [
    ['mode', 'Repeat over', `select:${LOOP_MODES.join('|')}`],
    ['from', 'Range: first number (a whole number)', 'number'],
    ['to', `Range: last number (at most ${LOOP_MAX} numbers in all)`, 'number'],
    ['items', `List: up to ${LOOP_MAX} values separated by commas, or var.<name> holding a list from an earlier step`, 'text'],
    ['body', 'Each time, go to step (finish the repeated steps with a Go to that comes back to this loop)', 'step'],
    ['done', 'When the loop is finished, go to step', 'step'],
  ];
}
// The values one pass takes, or { error }. ctx: the run context (vars live in ctx.vars).
export function loopItems(cfg = {}, ctx = {}) {
  const mode = LOOP_MODES.includes(cfg.mode) ? cfg.mode : 'range';
  if (mode === 'range') {
    const ok = (v) => /^-?\d{1,9}$/.test(String(v ?? '').trim());
    if (!ok(cfg.from) || !ok(cfg.to)) return { error: 'Loop: the first and last number must be whole numbers' };
    const a = Number(cfg.from); const b = Number(cfg.to);
    if (b < a) return { error: 'Loop: the last number is lower than the first' };
    if (b - a + 1 > LOOP_MAX) return { error: `Loop: a loop runs at most ${LOOP_MAX} times` };
    return { items: Array.from({ length: b - a + 1 }, (_, i) => String(a + i)) };
  }
  const src = String(cfg.items ?? '').trim();
  if (!src) return { error: 'Loop: the list is empty' };
  let list;
  if (/^var\.[A-Za-z0-9_.]{1,60}$/.test(src)) {
    let v = ctx.vars || {};
    for (const part of src.slice(4).split('.')) v = v && typeof v === 'object' ? v[part] : undefined;
    list = Array.isArray(v) ? v.map((x) => (x !== null && typeof x === 'object' ? JSON.stringify(x) : String(x ?? ''))) : typeof v === 'string' ? v.split(',') : null;
    if (!list) return { error: `Loop: ${src} is not a list in this run` };
  } else list = src.split(',');
  list = list.map((x) => String(x).trim().slice(0, 500)).filter(Boolean);
  if (!list.length) return { error: 'Loop: the list is empty' };
  if (list.length > LOOP_MAX) return { error: `Loop: a loop runs at most ${LOOP_MAX} times` };
  return { items: list };
}
// Shape check at publish: null when the loop is complete. A var.<name> list cannot be judged until the run.
export function loopIncomplete(cfg = {}) {
  const src = String(cfg.items || '').trim();
  if (cfg.mode === 'list' && /^var\./.test(src)) return /^var\.[A-Za-z0-9_.]{1,60}$/.test(src) ? null : 'Loop: the list name is not valid';
  return loopItems(cfg, {}).error || null;
}
// One pass of the loop. state: the run context's loops object. Returns { done } or { item, index, count, loops }.
export function loopPass(stepId, items, loops = {}) {
  const i = Math.max(0, Number(loops?.[stepId]?.i) || 0);
  const rest = { ...(loops || {}) };
  if (i >= items.length) { delete rest[stepId]; return { done: true, count: items.length, loops: rest }; }
  rest[stepId] = { i: i + 1 };
  return { done: false, item: items[i], index: i + 1, count: items.length, loops: rest };
}

// ---------- Webhook delivery log (GHL-548) ----------
export const LOG_KEEP_DAYS = 30;
export const LOG_PAGE = 50;
export function cleanDelivery(row) {
  return {
    id: Number(row.id), run_id: Number(row.run_id), step_id: String(row.step_id || ''), method: String(row.method || ''), host: String(row.host || ''),
    ok: Number(row.ok) === 1, status_code: row.status_code == null ? null : Number(row.status_code), error: String(row.error || ''),
    at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
  };
}

// ---------- Flag off keeps what was saved with the flag on ----------
const SECOND_KEY = /^r[1-5]_(field2|op2|value2|join)$/;
// A stored second check on a router rule (flag off): the rule must not match on its first check alone.
export function routerHasStoredSecond(cfg = {}, n) { return String(cfg[`r${n}_field2`] ?? '').trim() !== ''; }
// Save with CRM_WORKFLOW_ROUTER_GROUPS off: second-check keys the stored draft had come back when the incoming router lacks them (as carryNotes does).
export function carryRouterSecond(def, stored) {
  const old = new Map((stored?.steps || []).filter((x) => x?.type === 'router').map((x) => [String(x.id), x.config || {}]));
  if (!old.size) return def;
  return { ...def, steps: (def.steps || []).map((s) => {
    const was = s.type === 'router' ? old.get(String(s.id)) : null;
    if (!was) return s;
    const add = Object.fromEntries(Object.entries(was).filter(([k, v]) => SECOND_KEY.test(k) && v !== '' && s.config?.[k] == null));
    return Object.keys(add).length ? { ...s, config: { ...s.config, ...add } } : s;
  }) };
}

// Save with CRM_WORKFLOW_LOOP off: a stored loop keeps its whole config (mode, from, to, items, body, done) because no page offers its fields then.
// Applied to the incoming definition BEFORE validation, so a step it points to that was deleted is still refused as a missing step.
export function carryLoopConfig(def, stored) {
  if (typeof def === 'string') { try { def = JSON.parse(def || '{}'); } catch { return def; } }
  const old = new Map((stored?.steps || []).filter((x) => x?.type === 'loop').map((x) => [String(x.id), x.config || {}]));
  if (!old.size || !def || !Array.isArray(def.steps)) return def;
  return { ...def, steps: def.steps.map((s) => (s?.type === 'loop' && old.has(String(s.id)) ? { ...s, config: { ...old.get(String(s.id)) } } : s)) };
}
