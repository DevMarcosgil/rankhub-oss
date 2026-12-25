// src/crm/contact-filters.js — GoHighLevel parity W1.1: the advanced filters of a smart list (D-A1-003, 045, 049, 002).
//
// A filter is a field, an operator and a value. Filters inside a group must all match (AND); a contact stays in the list when it
// matches ANY group (OR). So `adv` is a list of groups, each a list of { field, op, value, value2, unit }:
//   [[a, b], [c]]   means   (a AND b) OR c
// Every value reaches SQL as a bound parameter; field and operator names are looked up in the tables below, never pasted.
import { fail } from './store.js';
import { config } from '../config.js';

export const MAX_GROUPS = 5;
export const MAX_CONDS = 8;
export const UNITS = ['days', 'weeks', 'months', 'years'];

export const DATE_OPS = ['today', 'tomorrow', 'yesterday', 'this_week', 'this_month', 'this_quarter', 'this_year', 'on', 'between', 'before', 'after', 'more_than', 'less_than', 'in_next', 'in_last', 'is_empty', 'is_not_empty'];
export const STRING_OPS = ['is', 'is_not', 'contains', 'not_contains', 'starts_with', 'ends_with', 'is_empty', 'is_not_empty'];
export const NUMBER_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'is_not_empty'];
export const ENUM_OPS = ['is', 'is_not'];
export const DND_OPS = ['on', 'off'];
export const ASSOC_OPS = ['has', 'none'];
const NO_VALUE = new Set(['today', 'tomorrow', 'yesterday', 'this_week', 'this_month', 'this_quarter', 'this_year', 'is_empty', 'is_not_empty', 'on_off']);

// kind: date | string | number | enum | dnd | assoc. sql: the column expression. isDateTime: a DATETIME (created_at), not a DATE.
export const FILTER_FIELDS = {
  created: { label: 'Date added', kind: 'date', sql: 'c.created_at', isDateTime: true },
  birthday: { label: 'Birthday', kind: 'date', sql: 'c.birthday' },
  age: { label: 'Age (years)', kind: 'number', sql: 'TIMESTAMPDIFF(YEAR, c.birthday, CURDATE())', needs: 'c.birthday' },
  name: { label: 'Name', kind: 'string', sql: 'c.name' },
  email: { label: 'Email', kind: 'string', sql: 'c.email' },
  phone: { label: 'Phone', kind: 'string', sql: 'c.phone' },
  company: { label: 'Company', kind: 'string', sql: 'c.company' },
  city: { label: 'City', kind: 'string', sql: 'c.city' },
  state: { label: 'State', kind: 'string', sql: 'c.state' },
  postal: { label: 'ZIP / postal', kind: 'string', sql: 'c.postal' },
  address: { label: 'Address', kind: 'string', sql: 'c.address_line1' },
  source: { label: 'Lead source', kind: 'string', sql: 'c.source' },
  description: { label: 'Description', kind: 'string', sql: 'c.description' },
  type: { label: 'Contact type', kind: 'enum', sql: "COALESCE((SELECT pr.contact_type FROM crm_contact_profile pr WHERE pr.contact_id=c.id AND pr.workspace_id=c.workspace_id), 'Customer')" },
  status: { label: 'Status', kind: 'enum', sql: 'c.status_key' },
  owner: { label: 'Owner', kind: 'enum', sql: 'c.owner_id', numeric: true },
  open_deals: { label: 'Open deals', kind: 'number', sql: "(SELECT COUNT(*) FROM crm_opportunities o WHERE o.contact_id=c.id AND o.workspace_id=c.workspace_id AND o.archived_at IS NULL AND o.status='open')" },
  tag_count: { label: 'Number of tags', kind: 'number', sql: '(SELECT COUNT(*) FROM crm_contact_tags t WHERE t.contact_id=c.id AND t.workspace_id=c.workspace_id)' },
  dnd: { label: 'Do not disturb', kind: 'dnd' },
  assoc: { label: 'Linked record', kind: 'assoc' },
  // W8.2 D-A4-139: a contact whose member record is an active member of a community group (value: the group number). Off unless CRM_COMMUNITY_GROUP_FILTER=1.
  community_group: { label: 'Community group', kind: 'group' },
};
// The field list a smart list offers: the community group filter only with its flag on, so the list reads as it did before when off.
export const fieldsForUi = () => (config.crm?.communityGroupFilter === true ? FILTER_FIELDS : Object.fromEntries(Object.entries(FILTER_FIELDS).filter(([k]) => k !== 'community_group')));
const OPS_OF = { date: DATE_OPS, string: STRING_OPS, number: NUMBER_OPS, enum: ENUM_OPS, dnd: DND_OPS, assoc: ASSOC_OPS, group: ENUM_OPS };
export const DND_CHANNELS = ['sms', 'email', 'any'];
// What a Linked-record filter can point at: the company, a deal, or a custom object type (object:<id>).
export const ASSOC_TARGETS = /^(company|deal|object:\d{1,12})$/;

// ---------- normalising what a form, the API or a saved smart list sends ----------
function cond(raw) {
  if (!raw || typeof raw !== 'object') fail(400, 'A filter needs a field, an operator and a value');
  const field = String(raw.field ?? '');
  const def = Object.hasOwn(FILTER_FIELDS, field) ? FILTER_FIELDS[field] : null;
  if (!def) fail(400, `Unknown filter field ${field.slice(0, 30)}`);
  if (def.kind === 'group' && config.crm?.communityGroupFilter !== true) fail(400, 'Community group filters are off');
  const op = String(raw.op ?? '');
  if (!OPS_OF[def.kind].includes(op)) fail(400, `${def.label} cannot be filtered with "${op.slice(0, 30)}"`);
  const out = { field, op };
  const value = raw.value == null ? '' : String(raw.value).trim().slice(0, 200);
  const value2 = raw.value2 == null ? '' : String(raw.value2).trim().slice(0, 200);
  if (def.kind === 'date') {
    if (['on', 'before', 'after'].includes(op)) out.value = ymd(value);
    else if (op === 'between') { out.value = ymd(value); out.value2 = ymd(value2); if (out.value > out.value2) fail(400, 'The first date comes before the second'); }
    else if (['more_than', 'less_than', 'in_next', 'in_last'].includes(op)) {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 3650) fail(400, 'Use a whole number from 0 to 3650');
      out.value = n; out.unit = UNITS.includes(raw.unit) ? raw.unit : 'days';
    }
  } else if (def.kind === 'string') {
    if (!NO_VALUE.has(op)) { if (!value) fail(400, `${def.label}: type a value`); out.value = value; }
  } else if (def.kind === 'number') {
    if (!NO_VALUE.has(op)) {
      const n = Number(value);
      if (!Number.isFinite(n)) fail(400, `${def.label} is a number`);
      out.value = n;
      if (op === 'between') { const m = Number(value2); if (!Number.isFinite(m) || m < n) fail(400, 'The second number is not below the first'); out.value2 = m; }
    }
  } else if (def.kind === 'enum') {
    if (!value) fail(400, `${def.label}: choose a value`);
    if (def.numeric && value !== 'none' && !/^\d{1,12}$/.test(value)) fail(400, 'Choose an owner');
    out.value = value;
  } else if (def.kind === 'dnd') {
    if (!DND_CHANNELS.includes(value)) fail(400, 'Choose sms, email or any channel');
    out.value = value;
  } else if (def.kind === 'assoc') {
    if (!ASSOC_TARGETS.test(value)) fail(400, 'Choose company, deal or a record type');
    out.value = value;
  } else if (def.kind === 'group') {
    if (!/^\d{1,12}$/.test(value)) fail(400, 'Community group: type the group number');
    out.value = value;
  }
  return out;
}
const ymd = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail(400, 'Dates use YYYY-MM-DD');
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) fail(400, 'That is not a real date');
  return s;
};
// groups: an array of arrays, a JSON string of one, or the flat form fields adv_<group>_<n>_<part> (see groupsFromForm).
export function normalizeAdv(input) {
  let g = input;
  if (typeof g === 'string') { try { g = JSON.parse(g || '[]'); } catch { fail(400, 'The advanced filters are not valid JSON'); } }
  if (g == null || (Array.isArray(g) && !g.length)) return [];
  if (!Array.isArray(g)) fail(400, 'Advanced filters are a list of groups');
  if (g.length && !Array.isArray(g[0])) g = [g]; // a flat list of filters is one group
  if (g.length > MAX_GROUPS) fail(400, `Use up to ${MAX_GROUPS} groups`);
  const out = [];
  for (const grp of g) {
    if (!Array.isArray(grp)) fail(400, 'Each group is a list of filters');
    if (grp.length > MAX_CONDS) fail(400, `Use up to ${MAX_CONDS} filters in a group`);
    const conds = grp.filter((c) => c && typeof c === 'object' && String(c.field ?? '') !== '').map(cond);
    if (conds.length) out.push(conds);
  }
  return out;
}
// The page's flat fields adv_<g>_<c>_<field|op|value|value2|unit> back into groups. Blank rows are dropped.
export function groupsFromForm(body) {
  const groups = new Map();
  for (const [k, v] of Object.entries(body || {})) {
    const m = /^adv_(\d{1,2})_(\d{1,2})_(field|op|value|value2|unit)$/.exec(k);
    if (!m) continue;
    const g = Number(m[1]); const c = Number(m[2]);
    if (!groups.has(g)) groups.set(g, new Map());
    if (!groups.get(g).has(c)) groups.get(g).set(c, {});
    groups.get(g).get(c)[m[3]] = Array.isArray(v) ? v[v.length - 1] : v;
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, cs]) => [...cs.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c).filter((c) => c.field));
}

// ---------- dates ----------
const pad = (n) => String(n).padStart(2, '0');
const fmt = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parse = (s) => new Date(`${s}T00:00:00Z`);
export function addDays(s, n) { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); }
export function addMonths(s, n) {
  const d = parse(s); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}
const shift = (s, n, unit) => (unit === 'weeks' ? addDays(s, n * 7) : unit === 'months' ? addMonths(s, n) : unit === 'years' ? addMonths(s, n * 12) : addDays(s, n));
// [from, toExclusive) in local calendar days for a date operator, or null when the operator has no range.
export function dayRange(op, today, c = {}) {
  const d = parse(today); const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  const monthStart = `${today.slice(0, 7)}-01`;
  const q0 = Math.floor(d.getUTCMonth() / 3) * 3;
  switch (op) {
    case 'today': return [today, addDays(today, 1)];
    case 'tomorrow': return [addDays(today, 1), addDays(today, 2)];
    case 'yesterday': return [addDays(today, -1), today];
    case 'this_week': return [addDays(today, -dow), addDays(today, 7 - dow)];
    case 'this_month': return [monthStart, addMonths(monthStart, 1)];
    case 'this_quarter': { const s = `${d.getUTCFullYear()}-${pad(q0 + 1)}-01`; return [s, addMonths(s, 3)]; }
    case 'this_year': return [`${d.getUTCFullYear()}-01-01`, `${d.getUTCFullYear() + 1}-01-01`];
    case 'on': return [c.value, addDays(c.value, 1)];
    case 'between': return [c.value, addDays(c.value2, 1)];
    case 'in_next': return [today, addDays(shift(today, c.value, c.unit), 1)];
    case 'in_last': return [shift(today, -c.value, c.unit), addDays(today, 1)];
    case 'less_than': return [shift(today, -c.value, c.unit), addDays(today, 1)]; // happened within the last N
    default: return null;
  }
}

// ---------- SQL ----------
const likeEsc = (s) => String(s).replace(/[\\%_]/g, '\\$&');
// toUtc(day) turns a local 'YYYY-MM-DD' into the UTC datetime that day starts at, for DATETIME columns. DATE columns use the day itself.
function condSql(c, ctx) {
  const def = FILTER_FIELDS[c.field];
  const args = [];
  const col = def.sql;
  if (def.kind === 'date') {
    const at = (day) => (def.isDateTime ? ctx.toUtc(day) : day);
    if (c.op === 'is_empty') return { sql: `${col} IS NULL`, args };
    if (c.op === 'is_not_empty') return { sql: `${col} IS NOT NULL`, args };
    if (c.op === 'before') return { sql: `${col} < ?`, args: [at(c.value)] };
    if (c.op === 'after') return { sql: `${col} >= ?`, args: [at(addDays(c.value, 1))] };
    if (c.op === 'more_than') return { sql: `${col} < ?`, args: [at(shift(ctx.today, -c.value, c.unit))] };
    const r = dayRange(c.op, ctx.today, c);
    return { sql: `(${col} >= ? AND ${col} < ?)`, args: [at(r[0]), at(r[1])] };
  }
  if (def.kind === 'string') {
    const e = `COALESCE(${col}, '')`;
    switch (c.op) {
      case 'is': return { sql: `${e} = ?`, args: [c.value] };
      case 'is_not': return { sql: `${e} <> ?`, args: [c.value] };
      case 'contains': return { sql: `${e} LIKE ?`, args: [`%${likeEsc(c.value)}%`] };
      case 'not_contains': return { sql: `${e} NOT LIKE ?`, args: [`%${likeEsc(c.value)}%`] };
      case 'starts_with': return { sql: `${e} LIKE ?`, args: [`${likeEsc(c.value)}%`] };
      case 'ends_with': return { sql: `${e} LIKE ?`, args: [`%${likeEsc(c.value)}`] };
      case 'is_empty': return { sql: `${e} = ''`, args };
      default: return { sql: `${e} <> ''`, args };
    }
  }
  if (def.kind === 'number') {
    const guard = def.needs ? `${def.needs} IS NOT NULL AND ` : '';
    const empty = def.needs ? `${def.needs} IS NULL` : '1=0';
    if (c.op === 'is_empty') return { sql: `(${empty})`, args };
    if (c.op === 'is_not_empty') return { sql: `(${def.needs ? `${def.needs} IS NOT NULL` : '1=1'})`, args };
    if (c.op === 'between') return { sql: `(${guard}${col} BETWEEN ? AND ?)`, args: [c.value, c.value2] };
    const cmp = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[c.op];
    return { sql: `(${guard}${col} ${cmp} ?)`, args: [c.value] };
  }
  if (def.kind === 'enum') {
    if (def.numeric && c.value === 'none') return { sql: c.op === 'is' ? `${col} IS NULL` : `${col} IS NOT NULL`, args };
    return { sql: c.op === 'is' ? `${col} = ?` : `(${col} IS NULL OR ${col} <> ?)`, args: [def.numeric ? Number(c.value) : c.value] };
  }
  if (def.kind === 'group') {
    // Member of the group by an active membership in this contact's project. Archived groups still count, so a restriction is not lost by archiving.
    const has = "EXISTS (SELECT 1 FROM mem_members mm JOIN mem_group_members gm ON gm.member_id=mm.id AND gm.workspace_id=mm.workspace_id AND gm.project_id=mm.project_id AND gm.status='active' WHERE mm.contact_id=c.id AND mm.workspace_id=c.workspace_id AND mm.project_id=c.project_id AND gm.group_id=?)";
    return c.op === 'is' ? { sql: has, args: [Number(c.value)] } : { sql: `NOT ${has}`, args: [Number(c.value)] };
  }
  if (def.kind === 'dnd') {
    const chans = c.value === 'any' ? ['sms', 'email'] : [c.value];
    const on = `EXISTS (SELECT 1 FROM crm_consent k WHERE k.contact_id=c.id AND k.workspace_id=c.workspace_id AND k.channel IN (${chans.map(() => '?').join(',')}) AND (k.suppressed=1 OR k.status='revoked'))`;
    return { sql: c.op === 'on' ? on : `NOT ${on}`, args: chans };
  }
  // assoc: a linked company, deal or custom object record
  let has;
  if (c.value === 'company') has = { sql: 'c.company_id IS NOT NULL', args: [] };
  else if (c.value === 'deal') has = { sql: `EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.contact_id=c.id AND o.workspace_id=c.workspace_id AND o.archived_at IS NULL${ctx.dealSql})`, args: [...ctx.dealArgs] };
  else has = { sql: "EXISTS (SELECT 1 FROM crm_object_links l JOIN crm_object_records r ON r.id=l.record_id AND r.workspace_id=l.workspace_id WHERE l.target_kind='contact' AND l.target_id=c.id AND l.workspace_id=c.workspace_id AND l.project_id=c.project_id AND r.type_id=? AND r.archived_at IS NULL)", args: [Number(c.value.slice(7))] };
  return c.op === 'has' ? has : { sql: `NOT ${has.sql}`, args: has.args };
}
// ctx: { today: 'YYYY-MM-DD' in the workspace time zone, toUtc(day), dealSql, dealArgs }
export function advSql(groups, ctx) {
  if (!groups?.length) return { sql: '', args: [] };
  const args = []; const parts = [];
  for (const g of groups) {
    const inner = g.map((c) => { const r = condSql(c, ctx); args.push(...r.args); return r.sql; });
    parts.push(`(${inner.join(' AND ')})`);
  }
  return { sql: ` AND (${parts.join(' OR ')})`, args };
}
