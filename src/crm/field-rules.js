// Pure rules shared by the CRM: the tag color palette and conditional custom-field visibility. No database here so
// unit tests can load it on its own.

// Stored as a key, never a raw CSS value, so a color can only be one of these.
export const TAG_COLORS = ['gray', 'red', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'purple', 'pink'];
export const colorKey = (v, fallback = null) => { const k = String(v ?? '').trim().toLowerCase(); return TAG_COLORS.includes(k) ? k : fallback; };

const norm = (field, v) => {
  if (field?.field_type === 'checkbox') return v === '1' || v === 1 || v === true || v === 'true' ? '1' : '0';
  return v == null ? '' : String(v);
};
// W1.4 (D-A1-016): a field may carry several conditions joined by AND or OR (show_rules + show_mode), and sit in a folder that has
// its own rule (folder_rules + folder_mode). With no show_rules the single show_if_field / show_if_value pair still works as before.
const asList = (v) => { if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } } return Array.isArray(v) ? v.filter(r => r && r.field) : []; };
export const rulesOf = (f) => { const l = asList(f.show_rules); return l.length ? l : f.show_if_field ? [{ field: f.show_if_field, value: f.show_if_value }] : []; };
export const hasRule = (f) => rulesOf(f).length > 0 || asList(f.folder_rules).length > 0;
// values: { field_key: text }. A field with no rule, or whose controller is not in `fields`, is visible.
// A field is visible only when its controller is visible and holds the wanted value (chains work; a loop hides both).
// With several conditions: AND needs every one that can be judged, OR needs any one. A condition on an unknown field is not judged.
function holds(rules, mode, values, byKey, field, seen) {
  const judged = [];
  for (const r of rules) {
    const ctl = byKey.get(r.field);
    if (!ctl) continue;
    if (seen.has(field.field_key)) return false;
    const next = new Set(seen); next.add(field.field_key);
    judged.push(isVisible(ctl, values, byKey, next) && norm(ctl, values[ctl.field_key]) === norm(ctl, r.value));
  }
  if (!judged.length) return true;
  return mode === 'or' ? judged.some(Boolean) : judged.every(Boolean);
}
export function isVisible(field, values, fields, seen = new Set()) {
  const own = rulesOf(field); const folder = asList(field.folder_rules);
  if (!own.length && !folder.length) return true;
  const byKey = fields instanceof Map ? fields : new Map(fields.map(f => [f.field_key, f]));
  if (own.length && !holds(own, field.show_mode === 'or' ? 'or' : 'and', values, byKey, field, seen)) return false;
  if (folder.length && !holds(folder, field.folder_mode === 'or' ? 'or' : 'and', values, byKey, field, seen)) return false;
  return true;
}
export function visibleKeys(fields, values) {
  const byKey = new Map(fields.map(f => [f.field_key, f]));
  return new Set(fields.filter(f => isVisible(f, values, byKey)).map(f => f.field_key));
}
