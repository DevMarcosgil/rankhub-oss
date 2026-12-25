// src/field/settings-core.js — lane I (2026-10-30, migration 331). Pure rules, no database, no network, unit-tested in
// test/settings-i.pure.test.js: permission groups and role presets, member search, multi-email parsing, seat checks,
// company profile checks, units and currency, catalog columns / sort / stats / CSV export, notification channel helpers.
import { toCsv } from '../util/csv.js';
import { folderList, folderInputList, MAX_JOB_FOLDERS } from './job-folder-rules.js';

const fail = (message) => { const e = new Error(message); e.crm = true; e.statusCode = 400; throw e; };
const text = (v, max, label) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (s.length > max) fail(`${label} can be at most ${max} characters`);
  return s;
};

// ---------- roles: grouped permissions ----------
// Every key here exists in team.PERMISSIONS or team.RESTRICTIONS (test/settings-i.pure.test.js proves it).
export const PERMISSION_GROUPS = [
  { key: 'jobs', label: 'Jobs', keys: ['jobs.view', 'jobs.edit', 'jobs.assigned_only'] },
  { key: 'forms', label: 'Fill out job forms', keys: ['forms.fill'] },
  { key: 'crm', label: 'Contacts and deals', keys: ['crm.assigned_only'] },
  { key: 'money', label: 'Money', keys: ['money.view', 'money.edit'] },
  { key: 'time', label: 'Time', keys: ['time.edit'] },
  { key: 'documents', label: 'Documents and photos', keys: ['documents.view', 'documents.edit'] },
  { key: 'team', label: 'Team administration', keys: ['admin'] },
  { key: 'books', label: 'Books', keys: ['books.view', 'books.edit', 'books.close'] },
  { key: 'properties', label: 'Properties', keys: ['properties.view', 'properties.edit', 'properties.assigned_only'] },
  { key: 'leases', label: 'Leases', keys: ['leases.view', 'leases.edit'] },
];
// 'none' | 'some' | 'all' for one group, given a role's permission list.
export function groupState(group, permissions) {
  const have = new Set(permissions || []);
  const n = group.keys.filter(k => have.has(k)).length;
  return n === 0 ? 'none' : n === group.keys.length ? 'all' : 'some';
}
export const groupsFor = (permissions) => PERMISSION_GROUPS.map(g => ({ ...g, state: groupState(g, permissions) }));
// Turn a whole group on or off. The "assigned only" restrictions narrow a role, so a group toggle never adds them.
export function toggleGroup(permissions, groupKey, on) {
  const g = PERMISSION_GROUPS.find(x => x.key === groupKey);
  if (!g) fail(`Unknown permission group ${groupKey}`);
  const grants = g.keys.filter(k => !k.endsWith('.assigned_only'));
  const set = new Set(permissions || []);
  for (const k of grants) { if (on) set.add(k); else set.delete(k); }
  return [...set];
}

// ---------- roles: standard set ----------
// Six starting roles, our own names and words. The permission keys are the Jobs-lane keys that exist today.
export const STANDARD_ROLES = [
  { name: 'Company Admin', color: '#7a3e9d', description: 'Runs the account: every job, every price, Books and the team.', permissions: ['jobs.view', 'jobs.edit', 'money.view', 'money.edit', 'time.edit', 'documents.view', 'documents.edit', 'admin', 'books.view', 'books.edit'] },
  { name: 'General Staff', color: '#4a6572', description: 'Sees jobs and documents. Does not see prices.', permissions: ['jobs.view', 'documents.view', 'documents.edit'] },
  { name: 'Sales Representative', color: '#1f7a8c', description: 'Works the jobs they are assigned: prices, proposals and documents.', permissions: ['jobs.view', 'jobs.edit', 'money.view', 'money.edit', 'documents.view', 'documents.edit', 'jobs.assigned_only'] },
  { name: 'Production Manager', color: '#c26a1b', description: 'Schedules crews and watches job costs. No team administration.', permissions: ['jobs.view', 'jobs.edit', 'money.view', 'time.edit', 'documents.view', 'documents.edit'] },
  { name: 'Office Admin', color: '#2e7d4f', description: 'Keeps the books and paperwork current. Cannot change the team.', permissions: ['jobs.view', 'jobs.edit', 'money.view', 'money.edit', 'documents.view', 'documents.edit', 'books.view', 'books.edit'] },
  { name: 'Field Technician', color: '#8a6d1d', description: 'Works assigned jobs, tracks time, adds photos, and fills out job forms.', permissions: ['jobs.view', 'forms.fill', 'time.edit', 'documents.view', 'documents.edit', 'jobs.assigned_only'] },
];
// Older saved names reset to the same preset. A workspace that already added "Field tech" is the Field Technician role.
const ROLE_ALIASES = { 'company admin': 'company admin', 'general staff': 'general staff', 'sales rep': 'sales representative', 'sales representative': 'sales representative', 'production manager': 'production manager', 'office admin': 'office admin', 'field tech': 'field technician', 'field technician': 'field technician' };
export const canonicalRoleName = (name) => ROLE_ALIASES[String(name || '').trim().toLowerCase()] || String(name || '').trim().toLowerCase();
// The permissions a role gets back on "Reset to defaults": its standard (or built-in) preset by name, else none.
export function presetFor(name, builtIns = []) {
  const n = canonicalRoleName(name);
  const hit = [...STANDARD_ROLES, ...builtIns].find(r => canonicalRoleName(r.name) === n);
  return hit ? [...hit.permissions] : null;
}
export function roleLook(input) {
  const color = String(input.color ?? '').trim();
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) fail('Role colour must look like #1a2b3c');
  return { color: color || null, description: text(input.description, 255, 'Role description') || null };
}

// ---------- members ----------
// Search (name, email, phone, title), filter by status and role name; stable order.
export function filterMembers(members, { q = '', status = '', role = '' } = {}) {
  const s = String(q).trim().toLowerCase();
  return (members || []).filter(m => {
    if (status && m.status !== status) return false;
    if (role && (m.field_role_name || m.workspace_role) !== role) return false;
    if (!s) return true;
    return [m.name, m.email, m.phone, m.job_title].some(v => String(v || '').toLowerCase().includes(s));
  });
}
// Several emails pasted at once (commas, semicolons, spaces, new lines). Lower-cased, de-duplicated, bad ones reported.
export function parseEmails(raw, { max = 25 } = {}) {
  const parts = String(raw ?? '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
  const good = []; const bad = [];
  for (const p of parts) {
    if (!/^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/.test(p) || p.length > 191) bad.push(p);
    else if (!good.includes(p)) good.push(p);
  }
  if (good.length > max) fail(`Invite at most ${max} people at a time`);
  return { good, bad };
}
// cap null/0 = no cap. used = active members + pending invitations.
export function seatCheck(cap, used, adding = 1) {
  const c = cap == null || cap === '' ? 0 : Number(cap);
  if (!Number.isFinite(c) || c < 0) fail('Seat cap must be a whole number, or blank for no cap');
  if (!c) return { ok: true, cap: null, used, left: null };
  return { ok: used + adding <= c, cap: c, used, left: Math.max(0, c - used) };
}

// ---------- company profile ----------
const URL_FIELDS = ['website', 'facebook_url', 'instagram_url', 'x_url', 'linkedin_url'];
const httpsOnly = (v, label) => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const u = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try { const p = new URL(u); if (!/^https?:$/.test(p.protocol) || !p.hostname.includes('.')) throw new Error('x'); } catch { fail(`${label} must be a web address`); }
  if (u.length > 300) fail(`${label} is too long`);
  return u;
};
export const UNITS = ['imperial', 'metric'];
export const CURRENCIES = ['USD', 'CAD'];
export const REGISTRATION_TYPES = ['Sole proprietor', 'LLC', 'Corporation', 'Partnership', 'Nonprofit', 'Other'];
export function profileFields(input, base = {}) {
  const pick = (k, fn) => (input[k] === undefined ? base[k] ?? null : fn(input[k]));
  const out = {
    legal_name: pick('legal_name', v => text(v, 160, 'Legal business name') || null),
    trade_name: pick('trade_name', v => text(v, 160, 'Trade name') || null),
    phone: pick('phone', v => { const s = text(v, 40, 'Phone'); if (s && !/^[0-9+()\-.\sx]{7,40}$/.test(s)) fail('Phone can hold digits, spaces and + ( ) - . only'); return s || null; }),
    email: pick('email', v => { const s = text(v, 191, 'Email').toLowerCase(); if (s && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) fail('Use a valid email address'); return s || null; }),
    description: pick('description', v => text(v, 250, 'Description') || null),
    license_number: pick('license_number', v => text(v, 80, 'Licence number') || null),
    address_line: pick('address_line', v => text(v, 200, 'Street address') || null),
    city: pick('city', v => text(v, 100, 'City') || null),
    state: pick('state', v => text(v, 60, 'State') || null),
    postal_code: pick('postal_code', v => text(v, 20, 'Postal code') || null),
    country: input.country === undefined ? (base.country || 'US') : (/^[A-Za-z]{2}$/.test(String(input.country).trim()) ? String(input.country).trim().toUpperCase() : fail('Country is a two-letter code')),
  };
  for (const k of URL_FIELDS) out[k] = pick(k, v => httpsOnly(v, k === 'x_url' ? 'X link' : k.replace('_url', '').replace(/^./, c => c.toUpperCase()) + ' link'));
  // W1.6 D-A1-100: the authorized representative, how the business is registered, the regions it serves, its niche and its branded domain.
  out.rep_name = pick('rep_name', v => text(v, 160, 'Authorized representative') || null);
  out.rep_title = pick('rep_title', v => text(v, 120, 'Representative title') || null);
  out.rep_email = pick('rep_email', v => { const s = text(v, 191, 'Representative email').toLowerCase(); if (s && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) fail('Use a valid representative email'); return s || null; });
  out.rep_phone = pick('rep_phone', v => { const s = text(v, 40, 'Representative phone'); if (s && !/^[0-9+()\-.\sx]{7,40}$/.test(s)) fail('Phone can hold digits, spaces and + ( ) - . only'); return s || null; });
  out.registration_type = pick('registration_type', v => { const s = text(v, 60, 'Registration type'); if (s && !REGISTRATION_TYPES.includes(s)) fail(`Registration type is one of: ${REGISTRATION_TYPES.join(', ')}`); return s || null; });
  out.registration_number = pick('registration_number', v => text(v, 80, 'Registration number') || null);
  out.regions = pick('regions', v => { const list = String(v ?? '').split(/[,\n;]/).map(x => x.trim()).filter(Boolean); if (list.length > 30 || list.some(x => x.length > 60)) fail('List up to 30 regions, each up to 60 characters'); return list.join(', ').slice(0, 500) || null; });
  out.niche = pick('niche', v => text(v, 120, 'Niche') || null);
  out.branded_domain = pick('branded_domain', v => { const s = text(v, 190, 'Branded domain').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); if (s && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(s)) fail('Branded domain looks like example.com'); return s || null; });
  return out;
}
export function preferenceFields(input, base = {}) {
  const units = input.units === undefined ? (base.units || 'imperial') : String(input.units).toLowerCase();
  const currency = input.currency === undefined ? (base.currency || 'USD') : String(input.currency).toUpperCase();
  if (!UNITS.includes(units)) fail(`Units must be one of: ${UNITS.join(', ')}`);
  if (!CURRENCIES.includes(currency)) fail(`Currency must be one of: ${CURRENCIES.join(', ')}`);
  // A checkbox form sends a hidden 0 and then the ticked 1, so an array counts by its last value; a missing field keeps the saved one (JSON callers).
  const flag = (k) => {
    if (input[k] === undefined) return Number(base[k] || 0);
    const raw = Array.isArray(input[k]) ? input[k][input[k].length - 1] : input[k];
    return ['1', 'on', 'true', true, 1].includes(raw) ? 1 : 0;
  };
  const pct = (k, label, max) => {
    if (input[k] === undefined) return Number(base[k] || 0);
    const s = String(input[k]).trim().replace(/%$/, '');
    const n = s === '' ? 0 : Number(s);
    if (!Number.isFinite(n) || n < 0 || n > max) fail(`${label} must be a number from 0 to ${max}`);
    return Math.round(n * 100) / 100;
  };
  let cap = input.team_seat_cap === undefined ? base.team_seat_cap ?? null : String(input.team_seat_cap).trim() === '' ? null : Number(input.team_seat_cap);
  if (cap !== null && (!Number.isSafeInteger(cap) || cap < 1 || cap > 1000)) fail('Seat cap must be a whole number from 1 to 1000, or blank for no cap');
  // Roofr lane L2 (RX-w6-10): the workspace default for a new proposal option: margin or markup, a default % and a minimum %.
  const ptype = input.proposal_profit_type === undefined ? (base.proposal_profit_type === 'markup' ? 'markup' : 'margin') : String(input.proposal_profit_type).trim().toLowerCase();
  if (!['margin', 'markup'].includes(ptype)) fail('Profit type must be margin or markup');
  const rateBp = (k, label) => {
    if (input[k] === undefined) return base[k.replace('_pct', '_rate_bp')] ?? null;
    const s = String(input[k]).trim().replace(/%$/, '');
    if (s === '') return null;
    const n = Number(s); const max = ptype === 'markup' ? 1000 : 99.99;
    if (!Number.isFinite(n) || n < 0 || n > max) fail(`${label} must be a number from 0 to ${max}`);
    return Math.round(n * 100);
  };
  // Roofr L5 (RX-w6-48, RX-w1-19/RX-w6-49): card title and default job folders.
  const cardTitle = input.job_card_title === undefined ? (base.job_card_title === 'customer' ? 'customer' : 'job') : String(input.job_card_title).trim().toLowerCase();
  if (!['job', 'customer'].includes(cardTitle)) fail('Job card title must be job or customer');
  const savedFolders = Array.isArray(base.default_job_folders) ? base.default_job_folders : folderList(base.default_job_folders);
  let folders = savedFolders.length ? JSON.stringify(savedFolders) : null; // JSON array column (migration 331)
  if (input.default_job_folders !== undefined) {
    // Rule: check the same list that gets saved. JSON parsing is only for reading the stored value above.
    const list = folderInputList(input.default_job_folders);
    if (list.some(l => l.length > 120)) fail('A folder name can be at most 120 characters');
    if (list.length > MAX_JOB_FOLDERS) fail(`At most ${MAX_JOB_FOLDERS} default folders`);
    folders = list.length ? JSON.stringify(list) : null;
  }
  return { units, currency, limit_costing_to_managers: flag('limit_costing_to_managers'), proposal_rep_signature: input.proposal_rep_signature === undefined ? base.proposal_rep_signature ?? null : flag('proposal_rep_signature'), team_seat_cap: cap, job_card_title: cardTitle, default_job_folders: folders,
    catalog_default_waste_pct: pct('catalog_default_waste_pct', 'Default waste %', 50), catalog_default_tax_pct: pct('catalog_default_tax_pct', 'Default tax %', 25),
    proposal_profit_type: ptype, proposal_default_rate_bp: rateBp('proposal_default_pct', 'Default profit %'), proposal_min_rate_bp: rateBp('proposal_min_pct', 'Minimum profit %') };
}
export function userProfileFields(input, base = {}) {
  const pick = (k, max, label) => (input[k] === undefined ? base[k] ?? null : text(input[k], max, label) || null);
  const photo = input.photo_url === undefined ? base.photo_url ?? null : httpsOnly(input.photo_url, 'Photo link');
  return { phone: pick('phone', 40, 'Phone'), job_title: pick('job_title', 80, 'Job title'), bio: pick('bio', 500, 'About you'), photo_url: photo, signature_name: pick('signature_name', 120, 'Signature name') };
}

// ---------- units and currency (display helpers; stored values stay imperial feet / sq ft / cents) ----------
const FT = 0.3048; const SQFT = 0.09290304;
export function lengthIn(ft, units) { const n = Number(ft); return units === 'metric' ? { value: Math.round(n * FT * 100) / 100, unit: 'm' } : { value: Math.round(n * 100) / 100, unit: 'ft' }; }
export function areaIn(sqft, units) { const n = Number(sqft); return units === 'metric' ? { value: Math.round(n * SQFT * 100) / 100, unit: 'm²' } : { value: Math.round(n * 100) / 100, unit: 'sq ft' }; }
export function moneyIn(cents, currency = 'USD') {
  const n = Number(cents) / 100;
  return `${currency === 'CAD' ? 'CA$' : '$'}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// ---------- catalog: columns, sort, stats, CSV ----------
export const CATALOG_COLUMNS = [
  { key: 'name', label: 'Item' }, { key: 'type', label: 'Type' }, { key: 'category', label: 'Category' }, { key: 'measure', label: 'Measured by' },
  { key: 'coverage', label: 'Coverage' }, { key: 'unit', label: 'Unit' }, { key: 'cost', label: 'Cost' }, { key: 'waste_pct', label: 'Waste %' },
  { key: 'tax_pct', label: 'Tax %' }, { key: 'supplier', label: 'Supplier' }, { key: 'sku', label: 'SKU' }, { key: 'pitch_band', label: 'Pitch' },
  { key: 'estimate_price', label: 'Estimate price' },
];
export const DEFAULT_CATALOG_COLUMNS = ['name', 'type', 'measure', 'coverage', 'unit', 'cost', 'supplier'];
export function normalizeColumns(list) {
  let arr = list;
  if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { arr = arr.split(','); } }
  const keys = CATALOG_COLUMNS.map(c => c.key);
  const out = [...new Set((Array.isArray(arr) ? arr : []).map(x => String(x).trim()).filter(k => keys.includes(k)))];
  if (!out.includes('name')) out.unshift('name'); // the item name always shows
  return out.length > 1 ? out : [...DEFAULT_CATALOG_COLUMNS];
}
export const CATALOG_SORTS = { name_asc: 'A to Z', name_desc: 'Z to A', newest: 'Newest first', oldest: 'Oldest first', manual: 'My order' };
export function sortItems(items, sort = 'name_asc') {
  const by = {
    name_asc: (a, b) => String(a.name).localeCompare(String(b.name)), name_desc: (a, b) => String(b.name).localeCompare(String(a.name)),
    newest: (a, b) => Number(b.id) - Number(a.id), oldest: (a, b) => Number(a.id) - Number(b.id),
    manual: (a, b) => (Number(a.sort_order || 0) - Number(b.sort_order || 0)) || String(a.name).localeCompare(String(b.name)),
  }[sort] || null;
  return by ? [...items].sort(by) : [...items];
}
export const filterBySupplier = (items, supplier) => {
  const s = String(supplier ?? '').trim().toLowerCase();
  if (!s) return items;
  if (s === '(none)') return items.filter(i => !String(i.supplier || '').trim());
  return items.filter(i => String(i.supplier || '').trim().toLowerCase() === s);
};
export function catalogStats(items) {
  const live = (items || []).filter(i => Number(i.active ?? 1) === 1);
  const withSupplier = live.filter(i => String(i.supplier || '').trim()).length;
  const withCost = live.filter(i => i.cost_cents != null).length;
  return { items: live.length, with_supplier: withSupplier, without_supplier: live.length - withSupplier, with_cost: withCost, without_cost: live.length - withCost,
    suppliers: [...new Map(live.map(i => String(i.supplier || '').trim()).filter(Boolean).map(n => [n.toLowerCase(), n])).values()].sort((a, b) => a.localeCompare(b)) }; // one per spelling ignoring case
}
// New order: ids in the order shown; positions 10, 20, 30 so a later insert can land between two.
export const orderPositions = (ids) => [...new Set((ids || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].map((id, i) => ({ id, sort_order: (i + 1) * 10 }));

// The export is the import's own header (uuid first), so download, edit and upload again updates the same items.
// Estimate-price columns are appended. A blank money cell is empty, never 0.00. A child price is a later row of the same item.
export const EXPORT_COLUMNS = ['uuid', 'name', 'type', 'measure_key', 'measure_keys', 'coverage', 'unit', 'cost', 'waste_pct', 'tax_pct', 'supplier', 'sku', 'pitch_band', 'category', 'item_code', 'long_description', 'estimate_unit', 'default_action', 'grade', 'unit_materials', 'unit_labor', 'unit_equipment', 'unit_market', 'labor_hours_per_unit', 'trade', 'quantity_source', 'include_subtractions', 'apply_op', 'min_charge_group', 'min_charge', 'debris_volume', 'price_list_name', 'effective_month', 'price_source_note'];
const csvDollars = (c) => (c == null || c === '' ? '' : (Number(c) / 100).toFixed(2));
const csvFlag = (v) => (v == null || v === '' ? '' : Number(v) ? 'yes' : 'no');
const csvPlain = (v) => (v == null ? '' : String(v));
function catalogCsvRow(i, price = null) {
  const src = price || i;
  return {
    uuid: i.public_id || '', name: i.name, type: i.type, measure_key: i.measure_key, measure_keys: (i.measure_keys || []).join('+'), coverage: i.coverage, unit: i.unit,
    cost: price ? '' : (i.cost_cents == null ? '' : (Number(i.cost_cents) / 100).toFixed(2)), waste_pct: i.waste_pct, tax_pct: i.tax_pct, supplier: i.supplier || '', sku: i.sku || '', pitch_band: i.pitch_band, category: i.category || '',
    item_code: i.item_code || '', long_description: i.long_description || '', price_list_name: i.price_list_name || '', effective_month: i.effective_month || '', price_source_note: i.price_source_note || '',
    estimate_unit: csvPlain(src.estimate_unit), default_action: csvPlain(price ? price.action : i.default_action), grade: csvPlain(price ? price.grade : i.grade),
    unit_materials: csvDollars(src.unit_materials_cents), unit_labor: csvDollars(src.unit_labor_cents), unit_equipment: csvDollars(src.unit_equipment_cents), unit_market: csvDollars(src.unit_market_cents),
    labor_hours_per_unit: csvPlain(src.labor_hours_per_unit), trade: csvPlain(src.trade), quantity_source: csvPlain(src.quantity_source),
    include_subtractions: csvFlag(src.include_subtractions), apply_op: csvFlag(src.apply_op), min_charge_group: csvPlain(src.min_charge_group), min_charge: csvDollars(src.min_charge_cents), debris_volume: csvPlain(src.debris_volume),
  };
}
export function catalogCsv(items) {
  const rows = [];
  for (const i of items || []) {
    rows.push(catalogCsvRow(i));
    for (const p of i.prices || []) rows.push(catalogCsvRow(i, p));
  }
  return toCsv(EXPORT_COLUMNS.map(key => ({ key, label: key })), rows);
}
export const BULK_ACTIONS = ['type', 'supplier', 'category', 'waste_pct', 'tax_pct', 'archive', 'restore'];

// ---------- notifications ----------
export const NEW_NOTIFICATION_KINDS = {
  report_purchased: 'Measurement report ordered', report_failed: 'Measurement report failed', report_completed: 'Measurement report ready',
  change_order_viewed: 'Change order opened', change_order_signed: 'Change order signed', work_order_viewed: 'Work order opened',
  work_order_accepted: 'Work order accepted', work_order_declined: 'Work order declined', invoice_viewed: 'Invoice opened',
  payment_request_paid: 'Payment request paid', payment_failed: 'Payment failed', calendar_event_added: 'Calendar event added',
  calendar_event_changed: 'Calendar event changed', calendar_event_removed: 'Calendar event removed', task_overdue: 'Task overdue',
};
export const CHANNELS = ['in_app', 'email', 'push', 'sms'];
// Rows from getPrefs() with one whole channel switched on or off.
export function applyChannel(prefs, channel, on) {
  if (!CHANNELS.includes(channel)) fail(`Channel must be one of: ${CHANNELS.join(', ')}`);
  return (prefs || []).map(p => ({ ...p, [channel]: !!on }));
}
export const SHARE_TRIGGERS = {
  report_completed: 'Measurement report ready', proposal_sent: 'Proposal sent', invoice_sent: 'Invoice sent',
  change_order_sent: 'Change order sent', work_order_sent: 'Work order sent', material_order_sent: 'Material order sent',
};
export function shareDefaultsFields(trigger, raw) {
  if (!SHARE_TRIGGERS[trigger]) fail('Unknown share trigger');
  const { good, bad } = parseEmails(raw, { max: 10 });
  if (bad.length) fail(`Not an email address: ${bad.join(', ')}`);
  return { trigger_key: trigger, emails: good };
}
