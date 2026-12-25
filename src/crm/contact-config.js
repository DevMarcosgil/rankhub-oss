// src/crm/contact-config.js — GoHighLevel parity W1.1 (migration 339): what the contacts list and the contact page show, and in
// what order, plus the extra emails and phones of one contact and its profile picture.
//
// Saved choices live in crm_contact_config: user_id 0 = the whole project (set by an owner or admin: searchable fields, regex
// search, duplicate rules, Add-contact fields, contact page layout, auto-save), a real user id = that person's own list columns
// and rows per page. Every read and write names workspace_id and project_id from the session, never from the request.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, activity, idOf } from './store.js';

const reader = { all: q, get: one, run: q };
const bool = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on';

// ---------- the fields of the Add-contact and Edit forms ----------
// kind: text | email | tel | date | decimal | textarea | country | status | source | owner
export const FORM_FIELDS = {
  name: { label: 'Name', kind: 'text', max: 160, required: true },
  email: { label: 'Email', kind: 'email', max: 254 },
  phone: { label: 'Phone', kind: 'tel', max: 40 },
  phone_mobile: { label: 'Mobile', kind: 'tel', max: 40 },
  phone_work: { label: 'Work', kind: 'tel', max: 40 },
  phone_other: { label: 'Other phone', kind: 'tel', max: 40 },
  company: { label: 'Company', kind: 'text', max: 160 },
  source: { label: 'Lead source', kind: 'source', max: 40 },
  status_key: { label: 'Status', kind: 'status', addOnly: true },
  birthday: { label: 'Birthday', kind: 'date' },
  owner_id: { label: 'Owner', kind: 'owner' },
  address_line1: { label: 'Address', kind: 'text', max: 160 },
  address_line2: { label: 'Address line 2', kind: 'text', max: 160 },
  city: { label: 'City', kind: 'text', max: 80 },
  state: { label: 'State / province', kind: 'text', max: 2 },
  postal: { label: 'ZIP / postal', kind: 'text', max: 12 },
  country: { label: 'Country', kind: 'country' },
  lat: { label: 'Latitude', kind: 'decimal' },
  lng: { label: 'Longitude', kind: 'decimal' },
  description: { label: 'Description', kind: 'textarea', max: 5000 },
};
export const ADD_DEFAULT = ['name', 'email', 'phone', 'company', 'phone_mobile', 'phone_work', 'address_line1', 'city', 'state', 'postal', 'country', 'status_key', 'source', 'description'];
export const EDIT_DEFAULT = ['name', 'email', 'phone', 'phone_mobile', 'phone_work', 'phone_other', 'company', 'source', 'birthday', 'owner_id', 'address_line1', 'address_line2', 'city', 'state', 'postal', 'country', 'lat', 'lng', 'description'];
// The sections of the contact page, in their default order. Details is the edit form and cannot be hidden.
// W8.4: the member portal section is listed only with CRM_MEMBERS_PORTAL_W84 on (flag off = the pre-W8.4 list).
export const sectionAllowed = (key) => key !== 'portal' || config.crm.membersPortalW84;
export const DETAIL_SECTIONS = [
  { key: 'feed', label: 'Timeline' }, { key: 'details', label: 'Details', fixed: true }, { key: 'extras', label: 'Other emails and phones' }, { key: 'profile', label: 'Type, label and consent' }, { key: 'portal', label: 'Member portal access' },
  { key: 'journey', label: 'Journey' }, { key: 'jobs', label: 'Jobs' }, { key: 'tasks', label: 'Tasks' }, { key: 'related', label: 'Related contacts' }, { key: 'company', label: 'Company' },
  { key: 'fields', label: 'Custom fields' }, { key: 'tags', label: 'Tags' }, { key: 'invoices', label: 'Invoices and subscriptions' }, { key: 'calls', label: 'Calls' },
  { key: 'notes', label: 'Notes' }, { key: 'summary', label: 'Summary' }, // KW Wave 1 F4/F3: the timeline leads the record (renamed from Activity feed); AI summary panel
];

// ---------- list columns, sorting, rows per page ----------
// sort: the ORDER BY expression, or null when the column cannot be sorted.
export const LIST_COLUMNS = [
  { key: 'name', label: 'Name', sort: 'c.name', locked: true },
  { key: 'status', label: 'Status', sort: 'c.status_key', text: true },
  { key: 'email', label: 'Email', sort: 'c.email', text: true },
  { key: 'phone', label: 'Phone', sort: 'c.phone', text: true },
  { key: 'city', label: 'City', sort: 'c.city', text: true },
  { key: 'company', label: 'Company', sort: 'c.company', text: true },
  { key: 'tags', label: 'Tags', sort: null },
  { key: 'source', label: 'Source', sort: 'c.source', text: true },
  { key: 'owner', label: 'Owner', sort: 'owner_name', text: true },
  { key: 'type', label: 'Type', sort: 'contact_type', text: true },
  { key: 'birthday', label: 'Birthday', sort: 'c.birthday' },
  { key: 'age', label: 'Age', sort: 'c.birthday' },
  { key: 'deals', label: 'Open deals', sort: 'open_deals' },
  { key: 'added', label: 'Added', sort: 'c.created_at' },
  { key: 'health', label: 'Health', sort: 'c.health_score' }, // KW Wave 1 F1: cached database-health score (migration 933)
];
export const OBJECT_COL = /^object:\d{1,12}$/;
export const DEFAULT_COLUMNS = ['status', 'email', 'phone', 'city', 'company', 'tags', 'source', 'added'];
export const PAGE_SIZES = [25, 50, 100, 250];
export const DEFAULT_PAGE_SIZE = 100;
const COL_KEYS = LIST_COLUMNS.map((c) => c.key);
export const sortOf = (raw) => {
  const [key, dir] = String(raw || '').split(':');
  const col = LIST_COLUMNS.find((c) => c.key === key && c.sort);
  return col ? { key: col.key, dir: dir === 'asc' || dir === 'desc' ? dir : col.text || col.key === 'name' ? 'asc' : 'desc', sql: col.sort, text: !!col.text } : null;
};
// ORDER BY for the list. A column's blanks sort last either way; the id breaks ties so a page never repeats a row.
export function orderSql(sort) {
  if (!sort) return 'c.created_at DESC, c.id DESC';
  const dir = sort.dir === 'asc' ? 'ASC' : 'DESC';
  const blank = sort.text ? `(${sort.sql} IS NULL OR ${sort.sql} = '')` : `(${sort.sql} IS NULL)`;
  return `${blank} ASC, ${sort.sql} ${dir}, c.id ${dir}`;
}

// The custom-object records linked to each contact on this page, for the object:<type id> columns: { contactId: { 'object:7': ['12 Oak St'] } }.
export async function linkedObjectNames(scope, contactIds, typeIds) {
  const ids = [...new Set(contactIds.map(Number).filter(Boolean))]; const types = [...new Set(typeIds.map(Number).filter(Boolean))];
  if (!ids.length || !types.length) return {};
  const rows = await q(`SELECT l.target_id AS cid, r.type_id, r.name FROM crm_object_links l JOIN crm_object_records r ON r.id=l.record_id AND r.workspace_id=l.workspace_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.target_kind='contact' AND l.target_id IN (${ids.map(() => '?').join(',')}) AND r.type_id IN (${types.map(() => '?').join(',')}) AND r.archived_at IS NULL ORDER BY r.name`, [scope.workspaceId, scope.projectId, ...ids, ...types]);
  const out = {};
  for (const r of rows) { const o = (out[r.cid] ||= {}); (o[`object:${r.type_id}`] ||= []).push(r.name); }
  return out;
}

// ---------- search fields ----------
// Each: the SQL that matches the term (one `?` per use, or `rx` for a regular expression).
export const SEARCH_FIELDS = {
  name: { label: 'Name', cols: ['c.name'] },
  email: { label: 'Email (and other emails)', cols: ['c.email', 'c.extra_emails'] },
  phone: { label: 'Phone (all numbers)', cols: ['c.phone', 'c.phone_mobile', 'c.phone_work', 'c.phone_other', 'c.extra_phones'] },
  company: { label: 'Company', cols: ['c.company'] },
  city: { label: 'City', cols: ['c.city'] },
  address: { label: 'Address', cols: ['c.address_line1', 'c.address_line2', 'c.postal'] },
  source: { label: 'Lead source', cols: ['c.source'] },
  description: { label: 'Description', cols: ['c.description'] },
  tags: { label: 'Tags', tag: true },
};
export const DEFAULT_SEARCH_FIELDS = ['name', 'email', 'phone', 'company'];
export const REGEX_MAX = 80;

// ---------- the saved-choice validators ----------
const list = (v, allowed, label, { min = 0, max = 40, extra = null } = {}) => {
  let a = v;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = a.split(','); } }
  if (!Array.isArray(a)) fail(400, `${label} is a list`);
  a = [...new Set(a.map((x) => String(x).trim()).filter(Boolean))];
  const bad = a.find((x) => !allowed.includes(x) && !(extra && extra.test(x)));
  if (bad) fail(400, `${label}: ${String(bad).slice(0, 40)} is not one of the choices`);
  if (a.length < min) fail(400, `${label}: choose at least ${min}`);
  return a.slice(0, max);
};
export const USER_KEYS = {
  // a column is one of the built-in ones, or the records of a custom object type linked to the contact (object:<type id>)
  list_columns: (v) => list(v, COL_KEYS, 'Columns', { max: 40, extra: OBJECT_COL }).filter((k) => k !== 'name'),
  page_size: (v) => (PAGE_SIZES.includes(Number(v)) ? Number(v) : fail(400, `Rows per page is ${PAGE_SIZES.join(', ')}`)),
};
export const PROJECT_KEYS = {
  search_fields: (v) => list(v, Object.keys(SEARCH_FIELDS), 'Searchable fields', { min: 1 }),
  search_regex: (v) => bool(v),
  dup_fields: (v) => list(v, ['email', 'phone', 'name_company'], 'Duplicate match fields', { min: 1 }),
  dup_block: (v) => bool(v),
  add_fields: (v) => {
    const a = list(v, Object.keys(FORM_FIELDS), 'Add-contact fields', { min: 1, max: 30 });
    return a.includes('name') ? a : ['name', ...a];
  },
  detail_fields: (v) => {
    const a = list(v, Object.keys(FORM_FIELDS).filter((k) => !FORM_FIELDS[k].addOnly), 'Contact page fields', { min: 1, max: 30 });
    return a.includes('name') ? a : ['name', ...a];
  },
  detail_sections: (v) => list(v, DETAIL_SECTIONS.filter((s) => sectionAllowed(s.key)).map((s) => s.key), 'Contact page sections', { min: 1 }),
  autosave: (v) => bool(v),
};
const PROJECT_DEFAULTS = {
  search_fields: DEFAULT_SEARCH_FIELDS, search_regex: false, dup_fields: ['phone', 'name_company'], dup_block: false,
  add_fields: ADD_DEFAULT, detail_fields: EDIT_DEFAULT, autosave: false,
  // a getter: the flag is read when the defaults are used, not when the module loads
  get detail_sections() { return DETAIL_SECTIONS.filter((s) => sectionAllowed(s.key)).map((s) => s.key); },
};

async function rows(db, scope, userId) {
  return db.all('SELECT k, v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, userId]);
}
const parse = (v) => { try { return JSON.parse(v); } catch { return undefined; } };
// A saved value that no longer validates (a column since removed) is dropped, not trusted.
function readKeys(found, validators) {
  const out = {};
  for (const r of found) {
    if (!validators[r.k]) continue;
    const v = parse(r.v);
    if (v === undefined) continue;
    try { out[r.k] = validators[r.k](v); } catch { /* ignore a stale value */ }
  }
  return out;
}
export async function projectConfig(scope, db = reader) {
  return { ...PROJECT_DEFAULTS, ...readKeys(await rows(db, scope, 0), PROJECT_KEYS) };
}
export async function userConfig(scope, db = reader) {
  const mine = scope.userId ? readKeys(await rows(db, scope, Number(scope.userId)), USER_KEYS) : {};
  return { list_columns: DEFAULT_COLUMNS, page_size: DEFAULT_PAGE_SIZE, ...mine };
}
// Writes only the keys sent. userScope: 'user' keys belong to the caller; 'project' keys need `admin` (the page checks).
async function save(scope, input, validators, userId, label) {
  const keys = Object.keys(validators).filter((k) => input[k] !== undefined);
  if (!keys.length) fail(400, 'Nothing to save');
  const clean = {};
  for (const k of keys) clean[k] = validators[k](input[k]);
  return tx(async (db) => {
    for (const k of keys) {
      await db.run('INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [scope.workspaceId, scope.projectId, userId, k, JSON.stringify(clean[k])]);
    }
    await activity(db, scope, `contacts.${label}`, null, keys.join(', '));
    return clean;
  });
}
export async function saveUserPrefs(scope, input) {
  if (!scope.userId) fail(400, 'Sign in to save your own list');
  return save(scope, input, USER_KEYS, Number(scope.userId), 'list_prefs');
}
export async function saveProjectConfig(scope, input) {
  return save(scope, input, PROJECT_KEYS, 0, 'config');
}
export async function resetProjectConfig(scope, input) {
  const keys = list(input.keys ?? Object.keys(PROJECT_KEYS), Object.keys(PROJECT_KEYS), 'Settings');
  await q(`DELETE FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=0 AND k IN (${keys.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...keys]);
  return { reset: keys };
}
// Sections in the order the page shows them: the saved order. Details is the edit form and cannot be hidden: when a saved order
// leaves it out it comes first.
export function orderedSections(cfg) {
  const all = DETAIL_SECTIONS.filter((s) => sectionAllowed(s.key)).map((s) => s.key);
  const order = (cfg.detail_sections || all).filter((k) => all.includes(k));
  if (!order.includes('details')) order.unshift('details');
  return order;
}

// ---------- other emails and phones ----------
export const EXTRA_MAX = 10;
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The stored list (JSON text from the importer or from here) as [{ value, label? }]. Never throws.
export function readExtraList(raw) {
  let a = raw;
  if (typeof a === 'string') { try { a = JSON.parse(a || '[]'); } catch { a = []; } }
  if (!Array.isArray(a)) return [];
  return a.map((x) => (typeof x === 'string' ? { value: x } : x && typeof x === 'object' ? { value: String(x.value ?? x.number ?? ''), label: x.label ? String(x.label) : undefined } : null)).filter((x) => x && x.value);
}
// Whatever a form, the API or a CSV cell sends, as a clean list of lowercase unique addresses. The primary is never repeated.
export function cleanExtraEmails(input, primaryEmail = null) {
  const primary = primaryEmail ? String(primaryEmail).trim().toLowerCase() : null;
  let a = input;
  if (typeof a === 'string') a = a.split(/[\s,;]+/);
  if (!Array.isArray(a)) fail(400, 'Other emails are a list');
  const out = [];
  for (const x of a) {
    const e = String(typeof x === 'object' && x ? x.value : x).trim().toLowerCase();
    if (!e) continue;
    if (e.length > 254 || !EMAIL_RX.test(e)) fail(400, `${e.slice(0, 60)} is not an email address`);
    if (e !== primary && !out.includes(e)) out.push(e);
  }
  if (out.length > EXTRA_MAX) fail(400, `Use up to ${EXTRA_MAX} other emails`);
  return out;
}
// [{ label, value }] from a list, from objects, or from two parallel lists a form posts (extra_phone[] and extra_phone_label[]).
export function cleanExtraPhones(input, primary = '') {
  let a = input;
  if (typeof a === 'string') a = a.split(/\r?\n|;/);
  if (!Array.isArray(a)) fail(400, 'Other phones are a list');
  const out = [];
  const seen = new Set([digits(primary)].filter(Boolean));
  for (const x of a) {
    const value = String(typeof x === 'object' && x ? x.value ?? x.number ?? '' : x).trim();
    const label = typeof x === 'object' && x ? String(x.label ?? '').trim().slice(0, 30) : '';
    if (!value) continue;
    if (value.length > 40) fail(400, 'A phone number is up to 40 characters');
    if (digits(value).length < 7) fail(400, `${value.slice(0, 40)} is not a phone number`);
    const d = digits(value);
    if (seen.has(d)) continue;
    seen.add(d);
    out.push(label ? { label, value } : { value });
  }
  if (out.length > EXTRA_MAX) fail(400, `Use up to ${EXTRA_MAX} other phone numbers`);
  return out;
}
export const digits = (p) => String(p || '').replace(/\D/g, '').slice(-10);
// A form posts parallel lists; this folds them into the objects cleanExtraPhones reads. JSON callers send objects already.
export function phonesFromForm(body) {
  if (body.extra_phones !== undefined) return body.extra_phones;
  if (body.extra_phone === undefined) return undefined;
  const nums = [].concat(body.extra_phone); const labels = [].concat(body.extra_phone_label ?? []);
  return nums.map((value, i) => ({ value, label: labels[i] || '' }));
}
export function emailsFromForm(body) {
  if (body.extra_emails !== undefined) return body.extra_emails;
  if (body.extra_email === undefined) return undefined;
  return [].concat(body.extra_email);
}
export const emailsText = (list) => readExtraList(list).map((x) => x.value.toLowerCase());

// ---------- profile picture ----------
export const MAX_PHOTO_BYTES = 200 * 1024;
const PHOTO_DATA = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
// Magic bytes, so a renamed file is refused whatever the data URL claims.
const MAGIC = { png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff], gif: [0x47, 0x49, 0x46, 0x38] };
export function photoFromDataUrl(v) {
  const m = String(v || '').trim().match(PHOTO_DATA);
  if (!m) fail(400, 'The picture must be a PNG, JPEG, WebP or GIF image');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) fail(400, 'The picture is empty');
  if (buf.length > MAX_PHOTO_BYTES) fail(400, 'The picture must be 200 KB or smaller');
  const kind = m[1];
  const ok = kind === 'webp' ? buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP' : MAGIC[kind].every((b, i) => buf[i] === b);
  if (!ok) fail(400, 'That file is not really a ' + kind.toUpperCase() + ' image');
  return { mime: `image/${kind}`, bytes: buf };
}
export async function savePhoto(db, scope, contactId, input) {
  if (bool(input.remove_photo)) {
    await db.run('DELETE FROM crm_contact_photos WHERE contact_id=? AND workspace_id=? AND project_id=?', [contactId, scope.workspaceId, scope.projectId]);
    return 'removed';
  }
  if (!input.photo_data) return null;
  const p = photoFromDataUrl(input.photo_data);
  await db.run('INSERT INTO crm_contact_photos (contact_id, workspace_id, project_id, mime, bytes) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE mime=VALUES(mime), bytes=VALUES(bytes)', [contactId, scope.workspaceId, scope.projectId, p.mime, p.bytes]);
  return 'saved';
}
export async function readPhoto(scope, contactId) {
  return one('SELECT mime, bytes, UNIX_TIMESTAMP(updated_at) AS v FROM crm_contact_photos WHERE contact_id=? AND workspace_id=? AND project_id=?', [idOf(contactId, 'Contact'), scope.workspaceId, scope.projectId]);
}

// ---------- owner and birthday ----------
export function birthdayOf(v) {
  if (v === undefined) return undefined;
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail(400, 'A birthday is written YYYY-MM-DD');
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) fail(400, 'That is not a real date');
  if (s > new Date().toISOString().slice(0, 10)) fail(400, 'A birthday cannot be in the future');
  if (s < '1900-01-01') fail(400, 'A birthday cannot be before 1900');
  return s;
}
// A workspace user id, or null for nobody. Another workspace's user is refused.
export async function ownerOf(db, scope, v) {
  if (v === undefined) return undefined;
  if (v === null || v === '' || v === 'none' || v === 'null') return null;
  const id = idOf(v, 'Owner');
  if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [id, scope.workspaceId])) fail(400, 'The owner must be a member of this workspace');
  return id;
}
