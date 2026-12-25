// src/crm/workflow-w44.js - GHL parity W4.4 (workflow builder): notes on a step and on the workflow, the problem list behind the
// Resolve errors panel, and the switch for the Issue Certificate step. Pure rules: no database, no network.
// src/crm/workflows.js calls these from the definition check, the builder model and the step lookup. Every behaviour here is behind
// a flag in config.crm (CRM_WORKFLOW_NOTES, CRM_WORKFLOW_RESOLVE_ERRORS, CRM_WORKFLOW_ISSUE_CERTIFICATE, CRM_WORKFLOW_SHORTCUTS,
// CRM_WORKFLOW_SWITCHER, CRM_WORKFLOW_PANEL_RESIZE). Off, each one behaves as it did before W4.4.
import { config } from '../config.js';
import { routerGroupFields, lfOn } from './workflow-lane-f.js';

export const W44_FLAGS = ['workflowNotes', 'workflowResolveErrors', 'workflowIssueCertificate', 'workflowShortcuts', 'workflowSwitcher', 'workflowPanelResize', 'workflowRouter', 'workflowStickyNotes', 'workflowRunErrors'];
export const w44On = (key) => config.crm?.[key] === true;
// The builder model carries these only when one of them is on, so a page with every flag off has no new key at all.
export function w44Features() {
  const f = {};
  for (const k of W44_FLAGS) if (w44On(k)) f[k] = true;
  return Object.keys(f).length ? f : null;
}

// ---------- notes (D-A3-007): team-only text, never sent, never run ----------
export const NOTE_MAX = 1000; // on one step
export const WF_NOTE_MAX = 4000; // on the workflow
// Trimmed text, clipped; blank is no note at all (the key is then dropped from the saved definition).
export function cleanNote(value, max) {
  const s = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  return s ? s.slice(0, max) : '';
}

// ---------- Resolve errors (D-A3-012): every unfinished step, with its number and id ----------
// errorsFor is stepConfigErrors from src/crm/workflows.js (passed in so this file has no import from it). Each message keeps the
// step's own number, and disabled steps are skipped, as the publish check skips them.
export function problemList(def, errorsFor) {
  const out = [];
  (def?.steps || []).forEach((s, i) => {
    if (!s || s.disabled) return;
    for (const m of errorsFor({ steps: [s] })) out.push({ step_id: s.id, index: i + 1, message: String(m).replace(/^Step 1 /, `Step ${i + 1} `) });
  });
  return out;
}

// ---------- team notes never leave the workspace (snapshots, exports, imports, the AI helper) ----------
// Removes the workflow note and every step note. Used wherever a definition leaves the workspace or goes to a model.
// Sticky notes are team notes too: they go with the workflow note unless the builder page itself asks to keep them (keepStickies).
export function stripNotes(def, { keepStickies = false } = {}) {
  if (!def || typeof def !== 'object') return def;
  const { notes, stickies, ...kept } = def;
  void notes;
  const rest = keepStickies && 'stickies' in def ? { ...kept, stickies } : kept;
  return { ...rest, ...(Array.isArray(def.steps) ? { steps: def.steps.map((s) => { if (!s || typeof s !== 'object' || !('note' in s)) return s; const { note, ...r } = s; void note; return r; }) } : {}) };
}
// A save with the flag off must not erase the notes already stored: each note the saved definition lacks is taken from the stored one.
export function carryNotes(def, stored) {
  if (!def || !stored) return def;
  const prior = new Map((stored.steps || []).filter((s) => s && s.note).map((s) => [s.id, s.note]));
  const steps = (def.steps || []).map((s) => (s && !s.note && prior.has(s.id) ? { ...s, note: prior.get(s.id) } : s));
  const out = { ...def, steps };
  if (!out.notes && stored.notes) out.notes = stored.notes;
  return out;
}

// ---------- Router (D-A3-051): up to five rules, checked in order; the first that holds sends the contact on ----------
// Rule n is config r<n>_field / r<n>_op / r<n>_value / r<n>_then. A rule with no field is off. Nothing matches: the else path.
export const ROUTER_MAX = 5;
export const ROUTER_OPS = ['has', 'not_has', 'eq', 'neq', 'contains', 'empty', 'not_empty', 'gt', 'lt'];
export const ROUTER_VALUE_OPS = ['eq', 'neq', 'contains', 'gt', 'lt']; // the same operators that need a value as If / Else
export function routerRules(cfg = {}) {
  const out = [];
  for (let n = 1; n <= ROUTER_MAX; n++) {
    const field = String(cfg[`r${n}_field`] ?? '').trim();
    if (!field) continue;
    out.push({ n, field, op: String(cfg[`r${n}_op`] || 'eq'), value: String(cfg[`r${n}_value`] ?? ''), then: String(cfg[`r${n}_then`] || '') });
  }
  return out;
}
export const routerPointerKeys = () => Array.from({ length: ROUTER_MAX }, (_, i) => `r${i + 1}_then`);
// The settings the step has (the form and the canvas drawer read these; the target of each rule is set by its arm on the canvas).
export function routerFields() {
  const out = [];
  for (let n = 1; n <= ROUTER_MAX; n++) {
    out.push([`r${n}_field`, `Rule ${n}: check (tag, email, phone, company, source, engagement_score, custom.<key>, var.<name>, trigger.<name>, deal.status, deal.stage_id, job.status; empty = rule off)`, 'text']);
    out.push([`r${n}_op`, `Rule ${n}: is`, `select:${ROUTER_OPS.join('|')}`]);
    out.push([`r${n}_value`, `Rule ${n}: value`, 'text']);
    if (lfOn('workflowRouterGroups')) out.push(...routerGroupFields(n)); // lane F D-A3-051: a second check joined by and / or
    out.push([`r${n}_then`, `Rule ${n}: if it matches, go to step`, 'step']);
  }
  out.push(['else', 'If no rule matches, go to step', 'step']);
  return out;
}

// ---------- sticky notes on the canvas (D-A3-006): team-only text, never sent or run ----------
export const STICKY_MAX = 20;
export const STICKY_COLORS = ['yellow', 'blue', 'green', 'pink'];
export const STICKY_TEXT_MAX = 500;
// Keeps at most STICKY_MAX notes with a safe id, a non-empty text (clipped) and a known colour. Anything else is dropped.
export function cleanStickies(list) {
  if (!Array.isArray(list)) return [];
  const out = []; const seen = new Set();
  for (const x of list) {
    if (out.length >= STICKY_MAX) break;
    if (!x || typeof x !== 'object') continue;
    const id = String(x.id ?? '');
    if (!/^[a-z0-9_-]{1,40}$/.test(id) || seen.has(id)) continue;
    const text = cleanNote(x.text, STICKY_TEXT_MAX);
    if (!text) continue;
    seen.add(id);
    out.push({ id, text, color: STICKY_COLORS.includes(x.color) ? x.color : 'yellow' });
  }
  return out;
}
// Flag off: the stored notes stay as they are on save (the page never shows them, and the save does not erase them).
export function carryStickies(def, stored) {
  if (!def || !stored || !Array.isArray(stored.stickies) || !stored.stickies.length) return def;
  return { ...def, stickies: stored.stickies };
}
export function stripStickies(def) {
  if (!def || typeof def !== 'object' || !('stickies' in def)) return def;
  const { stickies, ...rest } = def;
  void stickies;
  return rest;
}

// ---------- steps that failed in recent runs (D-A3-012, run time) ----------
export const RUN_ERROR_DAYS = 14;
// rows: step log rows, newest first (step_id, detail, created_at). The newest failure per step id, as { detail, at }.
export function runErrorsFrom(rows) {
  const out = {};
  for (const r of rows || []) {
    const id = String(r?.step_id ?? '');
    if (!id || out[id]) continue;
    const at = r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at || '');
    out[id] = { detail: String(r.detail || '').replace(/[\r\n]+/g, ' ').slice(0, 300), at };
  }
  return out;
}
