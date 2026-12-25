// The Roofing Books' dropdowns, mirrored into RankHub (migration 146). The sheet's Master List and A/P tabs carry data
// validation (Company, Status, Type, Lead Source, Sales Rep, Supplier: a fixed list or a range such as Settings!A2:A20).
// Before this, the app typed those fields freely and the sync wrote whatever was typed, so the sheet showed cells its
// own dropdown rejects ("Doors" under a Repair / Warranty / Reroof rule). Now:
//   - src/field/sheet-sync.js reads the rules on every pull (and the dry run) and stores them in
//     field_sync_settings.lists, keyed by the app field the column maps to;
//   - the job forms render a strict rule as a <select> and a warning-only rule as an input with suggestions
//     (the same two shapes Google Sheets shows), src/tools/field.js + views/tools/field-*.ejs;
//   - the store refuses an app edit that a strict list rejects (sheet and import rows are never refused: the sheet is
//     where they came from), and the push holds a value a strict list rejects instead of writing it.
// No database import here: store.js and sheet-sync.js both import this file, and sheet-sync.js imports store.js.
import { fail } from '../crm/store.js';

// app field -> sheet column, per tab, in the order the forms show them. Only fields the sheet may validate.
export const LIST_FIELDS = { master: ['company', 'status', 'type', 'lead_source', 'sales_rep', 'crew'], ap: ['supplier'] };
export const LIST_LABELS = { company: 'Company', status: 'Status', type: 'Type', lead_source: 'Lead Source', sales_rep: 'Sales Rep', crew: 'Crew Assigned', supplier: 'Supplier' };
// The fields a strict list gates (the store refuses, the push holds). Status is read for the panel but never gated:
// statuses are the app's workflow (migration 104, custom statuses are additive) and a job's other cells must still
// reach the sheet; a custom status is written and the sheet flags that one cell, as it did before.
export const HOLD_FIELDS = { master: ['company', 'type', 'lead_source', 'sales_rep', 'crew'], ap: ['supplier'] };
// Concierge Plan A (2026-10-07): job Types the app itself writes, whatever the sheet's Type dropdown says. A Concierge
// move makes one job of Type "Concierge" in the provider project (spec Decision 4). Like a custom status, the push
// writes it and the sheet flags that one cell; it is never held and never refused.
export const CONCIERGE_TYPE = 'Concierge';
export const APP_TYPES = [CONCIERGE_TYPE];
// A list longer than this is kept to its first values and loses `strict`: a truncated list must never refuse a value
// the sheet's own dropdown allows.
const MAX_VALUES = 1000;

// A1 range out of a ONE_OF_RANGE formula ("=Settings!$A$2:$A$20", "='2. Customer / Job Master List'!$E$15:$E").
export function rangeOfFormula(f) {
  const s = String(f || '').trim().replace(/^=/, '').replace(/\$/g, '');
  return /^(?:'(?:[^']|'')+'|[^'!]+)!.+$/.test(s) ? s : '';
}

// One grid sheet of a spreadsheets.get(includeGridData) answer -> { colIdx: { values, strict } | { range, strict } }.
// A column keeps the first rule seen on it (the sampled rows share one rule in practice). Rules that are not a list
// (a date, a number, a checkbox, a custom formula) are left out.
export function rulesOfGrid(sheet) {
  const out = {};
  for (const d of sheet?.data || []) {
    const c0 = Number(d.startColumn || 0);
    for (const r of d.rowData || []) {
      (r.values || []).forEach((cell, i) => {
        const dv = cell?.dataValidation;
        const col = c0 + i;
        if (!dv?.condition || out[col]) return;
        const t = dv.condition.type;
        const vals = (dv.condition.values || []).map(v => String(v.userEnteredValue ?? ''));
        if (t === 'ONE_OF_LIST') out[col] = { values: clean(vals), strict: !!dv.strict };
        else if (t === 'ONE_OF_RANGE' && rangeOfFormula(vals[0])) out[col] = { range: rangeOfFormula(vals[0]), strict: !!dv.strict };
      });
    }
  }
  return out;
}
export function clean(values) {
  const seen = new Set(); const out = [];
  for (const v of values) { const s = String(v ?? '').trim(); const k = s.toLowerCase(); if (!s || seen.has(k)) continue; seen.add(k); out.push(s); if (out.length >= MAX_VALUES) break; }
  return out;
}
// Column rules -> field rules for one tab: { field: { values, strict } }. cols is parseTab's { field: colIdx };
// resolved maps a range string to its values (the caller fetched them).
export function listsOfTab(tab, rules, cols, resolved = {}) {
  const out = {};
  for (const f of LIST_FIELDS[tab] || []) {
    const col = cols[f];
    const r = col === undefined ? null : rules[col];
    if (!r) continue;
    const raw = r.values || resolved[r.range] || [];
    const values = clean(raw);
    const truncated = raw.filter(v => String(v ?? '').trim()).length > MAX_VALUES;
    if (values.length) out[f] = { values, strict: !!r.strict && !truncated };
  }
  return out;
}

export function parseLists(raw) {
  if (!raw) return {};
  try {
    const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const out = {};
    for (const tab of Object.keys(LIST_FIELDS)) {
      if (!j?.[tab] || typeof j[tab] !== 'object') continue;
      out[tab] = {};
      for (const f of LIST_FIELDS[tab]) {
        const l = j[tab][f];
        if (l && Array.isArray(l.values) && l.values.length) out[tab][f] = { values: clean(l.values), strict: !!l.strict };
      }
    }
    return out;
  } catch { return {}; }
}
// The project's lists from its settings row (field_sync_settings.lists). db is a transaction handle (db.get) or
// absent; returns {} when the project has no sheet or no lists were read yet.
export async function listsFor(db, scope) {
  if (!db?.get || !scope?.projectId) return {};
  const row = await db.get('SELECT lists FROM field_sync_settings WHERE project_id=?', [scope.projectId]).catch(() => null);
  return parseLists(row?.lists);
}
export const listOf = (lists, tab, f) => lists?.[tab]?.[f] || null;
// Case-insensitive membership; returns the list's own spelling, or null.
export function inList(list, value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s) return '';
  return list.values.find(v => v.toLowerCase() === s) ?? null;
}
// What a strict list says about a value: null when fine (or no strict list), else the message. A blank is always fine.
export function offList(lists, tab, f, value) {
  const l = listOf(lists, tab, f);
  if (!l || !l.strict) return null;
  const s = String(value ?? '').trim();
  if (!s || inList(l, s) !== null) return null;
  if (tab === 'master' && f === 'type' && APP_TYPES.some((t) => t.toLowerCase() === s.toLowerCase())) return null; // Concierge Plan A
  return `${LIST_LABELS[f] || f} "${s.slice(0, 60)}" is not in the Roofing Books dropdown (${l.values.join(', ')})`;
}
// The store's gate for an app edit: a strict list refuses a value outside it; any list returns its own spelling.
export function checkList(lists, tab, f, value) {
  const l = listOf(lists, tab, f);
  const s = String(value ?? '').trim();
  if (!l || !s) return s;
  const hit = inList(l, s);
  if (hit !== null) return hit;
  if (l.strict) fail(400, `${LIST_LABELS[f] || f} must be one of the Roofing Books dropdown: ${l.values.join(', ')}`);
  return s;
}
// For a form: { values, strict, off } where off is the current value when it is outside the list (shown, flagged).
export function optionsFor(lists, tab, f, current) {
  const l = listOf(lists, tab, f);
  if (!l) return null;
  const cur = String(current ?? '').trim();
  return { values: l.values, strict: l.strict, off: cur && inList(l, cur) === null ? cur : '' };
}
