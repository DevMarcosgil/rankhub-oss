// src/crm/contacts-extra.js — JobNimbus batch 2 (migration 105): the contact record beyond name/email/phone.
// Structured address (US or Canada), typed phones, description, contact workflow status, related contacts, the
// lead-source list, display-name format, the per-contact activity feed, contact -> job and the global search.
// Same rules as store.js: scope comes from the session, money and ids are validated, every write is one transaction
// and lands in crm_activity. Base contact rules (unique email per project, events) stay in store.js: createContact is
// reused inside our transaction and the update repeats its checks so nothing is bypassed.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, txRetry, fail, str, idOf, emailOf, activity, createContact, tagsFor, dealVisibilitySql, taskVisibilitySql } from './store.js';
import { jobNotebookNotes } from '../integrations/rankhub-notes.js'; // F1/B2
import { emitEvent } from './events.js';
import { contactOwnSql, requireContactOwn } from '../field/job-access.js'; // W1.7 D-A1-129: only-my-contacts logins
import { createJob, businessTime, fmtDate } from '../field/store.js';
import { notTrashed } from '../field/schema-probe.js'; // peer 095 trash: deleted_at may not exist yet
import { can, maskMoneyText, jobFilterSql, photoFilterSql } from '../field/team.js'; // #83: amounts in Job Log text for roles without money.view
import { redactLogRows } from '../field/log-privacy.js'; // r12: per-rep commission amounts in Job Log lines
import * as cfg from './contact-config.js'; // W1.1: birthday, owner, other emails and phones, picture
import { refuseDuplicate } from './contact-dupes.js'; // W1.1: the project's "no duplicates" rule
import { readBulkContactRun, sameContactDeletion } from './bulk-contact-restore.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';

const reader = { all: q, get: one, run: q };

// ---------- the contact workflow ----------
export const DEFAULT_CONTACT_STATUSES = [
  ['lead', 'Lead', 'open'], ['contacted', 'Contacted', 'open'], ['appointment_set', 'Appointment Set', 'open'],
  ['estimate_sent', 'Estimate Sent', 'open'], ['customer', 'Customer', 'won'], ['lost', 'Lost', 'lost'], ['inactive', 'Inactive', 'lost'],
];
export const STATUS_KINDS = ['open', 'won', 'lost'];
const keyFrom = label => String(label).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 's_$1').slice(0, 40);

// Seeds the default workflow the first time a project asks for it (same shape as ensurePipeline).
export async function ensureContactStatuses(scope, db = reader) {
  const have = await db.get('SELECT COUNT(*) AS n FROM crm_contact_statuses WHERE project_id=?', [scope.projectId]);
  if (Number(have.n)) return;
  let pos = 0;
  for (const [key, label, kind] of DEFAULT_CONTACT_STATUSES) {
    await db.run('INSERT IGNORE INTO crm_contact_statuses (workspace_id, project_id, status_key, label, kind, position) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, key, label, kind, pos++]);
  }
}
export async function listContactStatuses(scope, { includeArchived = false } = {}) {
  await ensureContactStatuses(scope);
  return q(`SELECT * FROM crm_contact_statuses WHERE workspace_id=? AND project_id=? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY position, id`, [scope.workspaceId, scope.projectId]);
}
export async function createContactStatus(scope, input) {
  const label = str(input.label, { max: 60, min: 1, label: 'Status label' });
  const key = input.status_key ? String(input.status_key).trim() : keyFrom(label);
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) fail(400, 'Use a key of lowercase letters, digits and underscores');
  const kind = STATUS_KINDS.includes(input.kind) ? input.kind : 'open';
  return tx(async db => {
    await ensureContactStatuses(scope, db);
    if (await db.get('SELECT id FROM crm_contact_statuses WHERE project_id=? AND status_key=?', [scope.projectId, key])) fail(409, 'A status with that key already exists');
    const n = (await db.get('SELECT COUNT(*) AS n FROM crm_contact_statuses WHERE project_id=?', [scope.projectId])).n;
    if (Number(n) >= 30) fail(409, 'Use up to 30 contact statuses');
    const r = await db.run('INSERT INTO crm_contact_statuses (workspace_id, project_id, status_key, label, kind, position) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, key, label, kind, Number(n)]);
    await activity(db, scope, 'contact_status.created', r.insertId, label);
    return { id: r.insertId, status_key: key };
  });
}
export async function updateContactStatus(scope, input) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM crm_contact_statuses WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.status_id, 'Status'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Status not found');
    const label = input.label === undefined ? row.label : str(input.label, { max: 60, min: 1, label: 'Status label' });
    const kind = input.kind === undefined ? row.kind : (STATUS_KINDS.includes(input.kind) ? input.kind : fail(400, 'Kind must be open, won or lost'));
    const position = input.position === undefined ? row.position : Math.max(0, Math.min(999, Number(input.position) || 0));
    const archived = input.archived === undefined ? row.archived_at : (['1', 'true', 'on', true, 1].includes(input.archived) ? new Date() : null);
    if (archived && row.status_key === 'lead') fail(400, 'The Lead status is the default for new contacts and cannot be hidden');
    await db.run('UPDATE crm_contact_statuses SET label=?, kind=?, position=?, archived_at=? WHERE id=?', [label, kind, position, archived, row.id]);
    await activity(db, scope, 'contact_status.updated', row.id, label);
    return { id: row.id };
  });
}
export async function setContactStatus(scope, input) {
  return tx(async db => {
    const c = await ownedContact(db, scope, input.contact_id);
    await ensureContactStatuses(scope, db);
    const st = await db.get('SELECT * FROM crm_contact_statuses WHERE project_id=? AND status_key=? AND archived_at IS NULL', [scope.projectId, String(input.status_key || '').trim()]);
    if (!st) fail(400, 'Choose a contact status from the list');
    if (st.status_key === c.status_key) return { id: c.id, status_key: st.status_key, changed: false };
    await db.run('UPDATE crm_contacts SET status_key=?, revision=revision+1 WHERE id=?', [st.status_key, c.id]);
    await activity(db, scope, 'contact.status', c.id, `${labelOf(c.status_key)} → ${st.label}`);
    await emitEvent(db, scope, 'contact_changed', c.id, { status_key: st.status_key });
    return { id: c.id, status_key: st.status_key, changed: true };
  });
}
const labelOf = key => (DEFAULT_CONTACT_STATUSES.find(s => s[0] === key) || [key, key])[1];

// ---------- address, phones, description ----------
export const COUNTRIES = ['US', 'CA'];
const US_STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP'.split(' ');
const CA_PROVINCES = 'AB BC MB NB NL NS NT NU ON PE QC SK YT'.split(' ');
// Canada Post format A1A 1A1: no D, F, I, O, Q or U anywhere; no W or Z in the first position.
const CA_POSTAL = /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d$/i;
const US_ZIP = /^\d{5}(-\d{4})?$/;

export function countryOf(v) {
  if (v == null || String(v).trim() === '') return 'US';
  const c = String(v).trim().toUpperCase();
  if (!COUNTRIES.includes(c)) fail(400, 'Country must be US or CA');
  return c;
}
// Returns the region code in upper case; '' is allowed. Unknown codes are refused so a sheet export sorts cleanly.
export function regionOf(country, v) {
  const s = String(v ?? '').trim().toUpperCase();
  if (!s) return '';
  const list = country === 'CA' ? CA_PROVINCES : US_STATES;
  if (!list.includes(s)) fail(400, country === 'CA' ? 'Province must be a two-letter code such as ON' : 'State must be a two-letter code such as KY');
  return s;
}
// US: 12345 or 12345-6789. Canada: A1A 1A1 (stored with the space, upper case). '' is allowed.
export function postalOf(country, v) {
  const s = String(v ?? '').trim().toUpperCase();
  if (!s) return '';
  if (country === 'CA') {
    if (!CA_POSTAL.test(s)) fail(400, 'Postal code must look like K1A 0B1');
    const t = s.replace(/[ -]/g, '');
    return `${t.slice(0, 3)} ${t.slice(3)}`;
  }
  if (!US_ZIP.test(s)) fail(400, 'ZIP code must be 5 digits, or ZIP+4');
  return s;
}
export function coordOf(v, label, limit) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || Math.abs(n) > limit) fail(400, `${label} is not a valid coordinate`);
  return Math.round(n * 1e6) / 1e6;
}
const ADDRESS_KEYS = ['address_line1', 'address_line2', 'city', 'state', 'postal', 'country', 'lat', 'lng'];
const PHONE_KEYS = ['phone_mobile', 'phone_work', 'phone_other'];
// Validated extra columns for an insert or update; a key the caller did not send keeps base[key].
export function contactExtras(input, base = {}) {
  const out = {};
  const country = input.country === undefined ? countryOf(base.country) : countryOf(input.country);
  out.country = country;
  out.address_line1 = input.address_line1 === undefined ? (base.address_line1 ?? '') : str(input.address_line1, { max: 160, label: 'Address' });
  out.address_line2 = input.address_line2 === undefined ? (base.address_line2 ?? '') : str(input.address_line2, { max: 160, label: 'Address line 2' });
  out.city = input.city === undefined ? (base.city ?? '') : str(input.city, { max: 80, label: 'City' });
  out.state = input.state === undefined ? regionOf(country, base.state) : regionOf(country, input.state);
  out.postal = input.postal === undefined ? postalOf(country, base.postal) : postalOf(country, input.postal);
  out.lat = input.lat === undefined ? (base.lat == null ? null : Number(base.lat)) : coordOf(input.lat, 'Latitude', 90);
  out.lng = input.lng === undefined ? (base.lng == null ? null : Number(base.lng)) : coordOf(input.lng, 'Longitude', 180);
  if ((out.lat == null) !== (out.lng == null)) fail(400, 'Latitude and longitude go together');
  for (const k of PHONE_KEYS) out[k] = input[k] === undefined ? (base[k] ?? '') : str(input[k], { max: 40, label: k.replace('phone_', '') + ' phone' });
  out.description = input.description === undefined ? (base.description ?? null) : (str(input.description, { max: 5000, label: 'Description' }) || null);
  return out;
}
export function addressLine(c) {
  const parts = [c.address_line1, c.address_line2].filter(Boolean);
  const town = [c.city, [c.state, c.postal].filter(Boolean).join(' ')].filter(Boolean).join(' ');
  if (town) parts.push(town);
  if (c.country && c.country !== 'US') parts.push(c.country);
  return parts.join(', ');
}

// ---------- display name ----------
export const NAME_FORMATS = ['first_last', 'last_first', 'company_first'];
export function splitName(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return { first: words[0] || '', last: '' };
  return { first: words.slice(0, -1).join(' '), last: words[words.length - 1] };
}
export function displayName(contact, format = 'first_last') {
  const name = String(contact?.name || '').trim();
  const company = String(contact?.company_name || contact?.company || '').trim();
  if (format === 'last_first') { const { first, last } = splitName(name); return last ? `${last}, ${first}` : name; }
  if (format === 'company_first') return company ? `${company} – ${name}` : name;
  return name;
}
export async function workspaceSettings(scope) {
  const row = await one('SELECT * FROM crm_workspace_settings WHERE workspace_id=?', [scope.workspaceId]);
  return { display_name_format: row?.display_name_format || 'first_last', cal_hours_start: row ? Number(row.cal_hours_start) : 7, cal_hours_end: row ? Number(row.cal_hours_end) : 19, google_calendar: 'parked' };
}
export async function saveWorkspaceSettings(scope, input) {
  const cur = await workspaceSettings(scope);
  const format = input.display_name_format === undefined ? cur.display_name_format : (NAME_FORMATS.includes(input.display_name_format) ? input.display_name_format : fail(400, 'Display name format must be first_last, last_first or company_first'));
  const hour = (v, label, fallback) => { if (v === undefined || v === '') return fallback; const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 24) fail(400, `${label} must be an hour from 0 to 24`); return n; };
  const start = hour(input.cal_hours_start, 'Visible hours start', cur.cal_hours_start);
  const end = hour(input.cal_hours_end, 'Visible hours end', cur.cal_hours_end);
  if (end <= start) fail(400, 'Visible hours must end after they start');
  await q('INSERT INTO crm_workspace_settings (workspace_id, display_name_format, cal_hours_start, cal_hours_end) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE display_name_format=VALUES(display_name_format), cal_hours_start=VALUES(cal_hours_start), cal_hours_end=VALUES(cal_hours_end)', [scope.workspaceId, format, start, end]);
  await activity(reader, scope, 'settings.saved', null, `display ${format}, hours ${start}-${end}`);
  return { display_name_format: format, cal_hours_start: start, cal_hours_end: end };
}

// ---------- lead sources ----------
export async function listLeadSources(scope, { includeArchived = false } = {}) {
  return q(`SELECT * FROM crm_lead_sources WHERE workspace_id=? AND project_id=? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY position, name`, [scope.workspaceId, scope.projectId]);
}
export async function createLeadSource(scope, input) {
  const name = str(input.name, { max: 60, min: 1, label: 'Lead source' });
  return tx(async db => {
    if (await db.get('SELECT id FROM crm_lead_sources WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, 'That lead source already exists');
    const n = (await db.get('SELECT COUNT(*) AS n FROM crm_lead_sources WHERE project_id=?', [scope.projectId])).n;
    if (Number(n) >= 100) fail(409, 'Use up to 100 lead sources');
    const r = await db.run('INSERT INTO crm_lead_sources (workspace_id, project_id, name, position) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, Number(n)]);
    await activity(db, scope, 'lead_source.created', r.insertId, name);
    return { id: r.insertId, name };
  });
}
export async function archiveLeadSource(scope, input) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM crm_lead_sources WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.source_id, 'Lead source'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Lead source not found');
    const on = !['0', 'false', false, 0].includes(input.archived ?? '1');
    await db.run('UPDATE crm_lead_sources SET archived_at=? WHERE id=?', [on ? new Date() : null, row.id]);
    await activity(db, scope, on ? 'lead_source.archived' : 'lead_source.restored', row.id, row.name);
    return { id: row.id };
  });
}
// A contact's source: anything typed is kept (imports and forms set their own), but a value picked from the list is
// stored exactly as the list spells it.
async function sourceOf(db, scope, v, fallback) {
  if (v === undefined) return fallback;
  const s = str(v, { max: 40, label: 'Lead source' });
  if (!s) return fallback;
  const hit = await db.get('SELECT name FROM crm_lead_sources WHERE project_id=? AND LOWER(name)=LOWER(?)', [scope.projectId, s]);
  return hit ? hit.name : s;
}

// ---------- contact create / update with the extras ----------
async function ownedContact(db, scope, id) {
  const c = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL', [idOf(id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  await requireContactOwn(scope, c.id, db); // W1.7 D-A1-129
  return c;
}
const EXTRA_COLS = [...ADDRESS_KEYS, ...PHONE_KEYS, 'description'];
// Another contact of the project already answers to this address, as its main email or one of its other emails.
async function emailTaken(db, scope, email, exceptId) {
  return db.get(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id<>? AND deleted_at IS NULL AND merged_into_id IS NULL AND (email=? OR extra_emails LIKE ?) LIMIT 1`,
    [scope.workspaceId, scope.projectId, exceptId, email, `%"${email.replace(/[\\%_]/g, '\\$&')}"%`]);
}
// W1.1: the columns migration 339 and 085 added: birthday, owner, other emails and phones. A key the caller did not send keeps base's value.
// `email` and `phone` are the main values this contact ends up with, so the lists never repeat them.
async function moreFields(db, scope, input, base, email, phone, exceptId) {
  const birthday = cfg.birthdayOf(input.birthday);
  const owner = await cfg.ownerOf(db, scope, input.owner_id !== undefined ? input.owner_id : input.owner);
  const rawE = cfg.emailsFromForm(input); const rawP = cfg.phonesFromForm(input);
  const emails = rawE === undefined ? cfg.emailsText(base.extra_emails).filter(e => e !== email) : cfg.cleanExtraEmails(rawE, email);
  for (const e of emails) if (await emailTaken(db, scope, e, exceptId)) fail(409, `${e} already belongs to another contact`);
  const phones = rawP === undefined ? cfg.readExtraList(base.extra_phones) : cfg.cleanExtraPhones(rawP, phone);
  return {
    birthday: birthday === undefined ? (base.birthday ?? null) : birthday,
    owner_id: owner === undefined ? (base.owner_id ?? null) : owner,
    extra_emails: emails.length ? JSON.stringify(emails) : null,
    extra_phones: phones.length ? JSON.stringify(phones) : null,
  };
}
export async function createContactFull(scope, input) {
  const extras = contactExtras(input);
  return tx(async db => {
    const source = await sourceOf(db, scope, input.source, 'manual');
    const classified = classifyEmail(input.email);
    if (classified.reason === 'invalid') fail(400, 'Enter a valid email');
    const c = await createContact(db, scope, { ...input, email: classified.email, source });
    if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, scope, c.id, classified, input.email);
    await ensureContactStatuses(scope, db);
    let status = 'lead';
    if (input.status_key) {
      const st = await db.get('SELECT status_key FROM crm_contact_statuses WHERE project_id=? AND status_key=? AND archived_at IS NULL', [scope.projectId, String(input.status_key)]);
      status = st ? st.status_key : fail(400, 'Choose a contact status from the list');
    }
    const more = await moreFields(db, scope, input, { owner_id: c.owner_id }, c.email, c.phone, c.id); // W1.7 D-A1-129: a login limited to its own contacts keeps the owner createContact set
    await refuseDuplicate(db, scope, { email: c.email, phones: [c.phone, extras.phone_mobile, extras.phone_work, extras.phone_other, ...cfg.readExtraList(more.extra_phones).map(x => x.value)].filter(Boolean), exceptId: c.id });
    await db.run(`UPDATE crm_contacts SET ${EXTRA_COLS.map(k => `${k}=?`).join(', ')}, status_key=?, birthday=?, owner_id=?, extra_emails=?, extra_phones=? WHERE id=? AND workspace_id=?`,
      [...EXTRA_COLS.map(k => extras[k]), status, more.birthday, more.owner_id, more.extra_emails, more.extra_phones, c.id, scope.workspaceId]);
    await cfg.savePhoto(db, scope, c.id, input);
    return db.get('SELECT * FROM crm_contacts WHERE id=?', [c.id]);
  });
}
// The same revision check and email rule as store.updateContact, plus the 105 columns, in one statement.
export async function updateContactFull(scope, input) {
  return tx(async db => {
    const row = await ownedContact(db, scope, input.contact_id);
    if (row.revision !== Number(input.revision)) fail(409, 'This contact changed. Refresh before saving.');
    const name = input.name === undefined ? row.name : str(input.name, { max: 160, min: 1, label: 'Name' });
    let classified = null;
    let email;
    if (input.email === undefined) email = row.email;
    else {
      classified = classifyEmail(input.email);
      if (classified.reason === 'invalid') fail(400, 'Enter a valid email');
      email = classified.email;
    }
    // W1.1: make one of the other emails the main one; the old main email becomes an other email.
    let swapped = null;
    if (input.primary_email) {
      const pe = String(input.primary_email).trim().toLowerCase();
      if (pe !== email) {
        if (!cfg.emailsText(row.extra_emails).includes(pe)) fail(400, 'That address is not one of this contact\'s other emails');
        if (!classifyEmail(pe).email) fail(400, 'Choose a valid email address as the primary email.');
        swapped = email; email = pe;
      }
    }
    if (email && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND id<>?', [scope.projectId, email, row.id])) fail(409, 'Another contact uses that email');
    const phone = input.phone === undefined ? row.phone : str(input.phone, { max: 40, label: 'Phone' });
    const company = input.company === undefined ? row.company : str(input.company, { max: 160, label: 'Company' });
    const source = await sourceOf(db, scope, input.source, row.source);
    const extras = contactExtras(input, row);
    const more = await moreFields(db, scope, input, swapped ? { ...row, extra_emails: JSON.stringify([...cfg.emailsText(row.extra_emails).filter(e => e !== email), swapped]) } : row, email, phone, row.id);
    if (swapped) { const list = more.extra_emails ? JSON.parse(more.extra_emails) : []; if (!list.includes(swapped)) list.push(swapped); more.extra_emails = JSON.stringify(list); }
    await refuseDuplicate(db, scope, { email: email !== row.email ? email : null, phones: phone && phone !== row.phone ? [phone] : [], exceptId: row.id });
    await db.run(`UPDATE crm_contacts SET name=?, email=?, phone=?, company=?, source=?, ${EXTRA_COLS.map(k => `${k}=?`).join(', ')}, birthday=?, owner_id=?, extra_emails=?, extra_phones=?, revision=revision+1 WHERE id=? AND workspace_id=?`,
      [name, email, phone, company, source, ...EXTRA_COLS.map(k => extras[k]), more.birthday, more.owner_id, more.extra_emails, more.extra_phones, row.id, scope.workspaceId]);
    await cfg.savePhoto(db, scope, row.id, input);
    if (more.owner_id !== (row.owner_id ?? null)) await (await import('./deals-w12.js')).syncContactOwner(db, scope, row.id, more.owner_id); // W1.2: the follower sync setting
    if (classified) await recordPlaceholderIfNeeded(db, scope, row.id, classified, input.email);
    await activity(db, scope, 'contact.updated', row.id, name);
    await emitEvent(db, scope, 'contact_changed', row.id, {});
    return db.get('SELECT * FROM crm_contacts WHERE id=?', [row.id]);
  });
}

// W1.1: picture, other emails and other phones from their own form on the contact page (no revision needed; the stored row's revision is used).
export async function saveContactExtras(scope, input) {
  const row = await ownedContact(reader, scope, input.contact_id);
  return updateContactFull(scope, { ...input, revision: row.revision, name: undefined, email: undefined, phone: undefined });
}

// ---------- related contacts ----------
export async function listRelations(scope, contactId) {
  const id = idOf(contactId, 'Contact');
  const mine = await contactOwnSql(scope, 'c');
  const assigned = await jobFilterSql(scope, 'vj.id');
  const jobGate = assigned.sql ? ` AND EXISTS (SELECT 1 FROM field_jobs vj WHERE vj.contact_id=c.id AND vj.project_id=c.project_id${assigned.sql})` : '';
  return q(`SELECT r.id, r.relation, r.contact_id, r.related_contact_id, c.name AS related_name, c.phone AS related_phone, c.email AS related_email, c.company AS related_company
    FROM crm_contact_relations r JOIN crm_contacts c ON c.id=r.related_contact_id AND c.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.contact_id=? AND c.project_id=r.project_id
      AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL${mine.sql}${jobGate}
    ORDER BY c.name, r.id LIMIT 100`, [scope.workspaceId, scope.projectId, id, ...mine.args, ...assigned.args]);
}
export async function addRelation(scope, input) {
  const relation = str(input.relation, { max: 60, label: 'Relation' });
  return tx(async db => {
    const a = await ownedContact(db, scope, input.contact_id);
    const b = await ownedContact(db, scope, input.related_contact_id);
    if (a.id === b.id) fail(400, 'A contact cannot be related to itself');
    if (await db.get('SELECT id FROM crm_contact_relations WHERE contact_id=? AND related_contact_id=?', [a.id, b.id])) fail(409, 'Those contacts are already related');
    const r = await db.run('INSERT INTO crm_contact_relations (workspace_id, project_id, contact_id, related_contact_id, relation) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, a.id, b.id, relation]);
    // The reverse row, so the link shows on both records; its label is the same word unless the user edits it.
    await db.run('INSERT IGNORE INTO crm_contact_relations (workspace_id, project_id, contact_id, related_contact_id, relation) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, b.id, a.id, relation]);
    await activity(db, scope, 'contact.related', a.id, `${a.name} ↔ ${b.name}${relation ? ` (${relation})` : ''}`);
    return { id: r.insertId };
  });
}
export async function removeRelation(scope, input) {
  return tx(async db => {
    const r = await db.get('SELECT * FROM crm_contact_relations WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.relation_id, 'Relation'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Relation not found');
    await db.run('DELETE FROM crm_contact_relations WHERE (contact_id=? AND related_contact_id=?) OR (contact_id=? AND related_contact_id=?)', [r.contact_id, r.related_contact_id, r.related_contact_id, r.contact_id]);
    await activity(db, scope, 'contact.unrelated', r.contact_id, String(r.related_contact_id));
    return { id: r.id };
  });
}

// ---------- contact <-> job ----------
export async function jobsForContact(scope, contactId, { hideMoney = false } = {}) {
  const only = await jobFilterSql(scope, 'id'); // r11: assigned-only roles
  const rows = await q(`SELECT id, job_code, status, type, address, price_cents, date_received, lat, lng FROM field_jobs WHERE workspace_id=? AND project_id=? AND contact_id=? AND archived_at IS NULL${await notTrashed('')} ${only.sql} ORDER BY id DESC LIMIT 100`, [scope.workspaceId, scope.projectId, idOf(contactId, 'Contact'), ...only.args]);
  if (hideMoney) for (const j of rows) j.price_cents = null; // #83
  return rows;
}
// "New job from this contact": the job starts with the contact's address and the lead source they came in with.
export async function jobFromContact(scope, input) {
  return txRetry(async db => { // the Job ID sequence bump can meet MariaDB 1020 when another job is made at once (crm/store.js)
    const c = await ownedContact(db, scope, input.contact_id);
    const address = input.address !== undefined ? input.address : addressLine(c);
    return createJob(db, scope, { contact_id: c.id, address, lead_source: input.lead_source ?? c.source, type: input.type, description: input.description, price: input.price, creation_source: input.creation_source, said: `New job from contact ${c.name}` });
  });
}

// ---------- activity feed ----------
// One chronological timeline per contact: CRM activity on the record, notes, tasks (created / completed),
// appointments and the Job Log of every job that belongs to the contact. Newest first.
// r13-crm GHL #24: the unified timeline adds deals, proposals, invoices/payments, messages, form submissions, contracts and
// manual actions to the same list.
export const FEED_KINDS = ['activity', 'note', 'task', 'appointment', 'job', 'deal', 'proposal', 'invoice', 'message', 'form', 'contract', 'manual'];
// hideMoney (#83, a role without money.view): amounts in every line are masked BEFORE the search filter runs, so a
// search for a dollar figure cannot reveal which line carries it.
export async function contactFeed(scope, contactId, { kind = '', search = '', limit = 200, hideMoney = false } = {}) {
  const id = idOf(contactId, 'Contact');
  const ws = scope.workspaceId; const pid = scope.projectId;
  const items = [];
  const want = k => !kind || kind === k;
  if (want('activity')) {
    const rows = await q(`SELECT a.id, a.action, a.detail, a.created_at, u.name AS actor FROM crm_activity a LEFT JOIN users u ON u.id=a.actor_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.entity_id=? AND a.action LIKE 'contact.%' ORDER BY a.id DESC LIMIT 200`, [ws, pid, id]);
    for (const r of rows) items.push({ kind: 'activity', id: r.id, at: r.created_at, title: r.action, text: r.detail, who: r.actor || '' });
  }
  if (want('note')) {
    const rows = await q('SELECT n.id, n.body, n.created_at, u.name AS author FROM crm_notes n LEFT JOIN users u ON u.id=n.actor_id WHERE n.workspace_id=? AND n.contact_id=? ORDER BY n.id DESC LIMIT 200', [ws, id]);
    for (const r of rows) items.push({ kind: 'note', id: r.id, at: r.created_at, title: 'Note', text: r.body, who: r.author || '' });
  }
  if (want('note')) {
    // F1/B2: notes saved on this contact's jobs (the Notes notebook) belong on the contact
    // record too — before this they were visible only inside the Notes app.
    try {
      const onlyN = await jobFilterSql(scope, 'j.id');
      const jobs = await q(`SELECT j.id, j.job_code FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.contact_id=?${await notTrashed('j')}${onlyN.sql} ORDER BY j.id DESC LIMIT 15`, [ws, pid, id, ...onlyN.args]);
      for (const jb of jobs) {
        const { notes } = await jobNotebookNotes({ workspaceId: ws, userId: scope.userId, projectId: pid, jobId: Number(jb.id), restricted: hideMoney, limit: 5 });
        for (const n of notes) items.push({ kind: 'note', id: 0, at: n.updated || n.created, title: `${jb.job_code} · Job note`, text: `${n.title ? `${n.title} — ` : ''}${String(n.body || '').slice(0, 200)}`, who: '', job_id: Number(jb.id) });
      }
    } catch { /* notebook unavailable: the rest of the feed still renders */ }
  }
  if (want('task')) {
    const onlyTask = await jobFilterSql(scope, 't.job_id', { nullable: true }); // r13-crm: a task on a job this login may not see stays hidden
    const rows = await q(`SELECT t.id, t.title, t.due_at, t.completed_at, t.created_at, t.job_id, u.name AS assignee FROM crm_tasks t LEFT JOIN users u ON u.id=t.assignee_id WHERE t.workspace_id=? AND t.project_id=? AND t.contact_id=?${onlyTask.sql} ORDER BY t.id DESC LIMIT 200`, [ws, pid, id, ...onlyTask.args]);
    for (const r of rows) {
      items.push({ kind: 'task', id: r.id, at: r.created_at, title: 'Task added', text: r.title + (r.due_at ? ` (due ${fmtDate(r.due_at)})` : ''), who: r.assignee || '', job_id: r.job_id });
      if (r.completed_at) items.push({ kind: 'task', id: r.id, at: r.completed_at, title: 'Task done', text: r.title, who: r.assignee || '', job_id: r.job_id });
    }
  }
  if (want('appointment')) {
    let rows = await q('SELECT a.id, a.title, a.status, a.start_ms, a.created_at, k.name AS calendar_name FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id WHERE a.workspace_id=? AND a.project_id=? AND a.contact_id=? ORDER BY a.id DESC LIMIT 200', [ws, pid, id]);
    if (config.crm?.calendarAccessAll === true) rows = await (await import('./calendar-w32.js')).keepReadable(scope, rows); // lane B D-A2-032: a calendar's view and own-only rights apply here too
    for (const r of rows) items.push({ kind: 'appointment', id: r.id, at: r.created_at, title: `Appointment ${r.status}`, text: `${r.calendar_name}${r.title ? `: ${r.title}` : ''} on ${businessTime(new Date(Number(r.start_ms)))} ET`, who: '' });
  }
  if (want('job')) {
    // r12: an assigned-only role reads the Job Log of its own jobs only (like jobsForContact above), and commission lines
    // of other reps come back with the amount hidden (src/field/log-privacy.js), before the money mask and the search.
    const only = await jobFilterSql(scope, 'j.id');
    const rows = await q(`SELECT l.id, l.kind, l.said, l.next_action, l.created_at, l.job_id, l.subject_worker_id, j.job_code FROM field_log l JOIN field_jobs j ON j.id=l.job_id
      WHERE j.workspace_id=? AND j.project_id=? AND j.contact_id=?${await notTrashed('j')}${only.sql} ORDER BY l.id DESC LIMIT 300`, [ws, pid, id, ...only.args]);
    await redactLogRows(scope, rows);
    for (const r of rows) items.push({ kind: 'job', id: r.id, at: r.created_at, title: `${r.job_code} · ${r.kind}`, text: r.said + (r.next_action ? ` → ${r.next_action}` : ''), who: '', job_id: r.job_id });
  }
  await timelineExtra(scope, id, want, items); // r13-crm
  if (hideMoney) for (const i of items) { i.title = maskMoneyText(i.title); i.text = maskMoneyText(i.text); }
  const needle = String(search || '').trim().toLowerCase();
  const out = (needle ? items.filter(i => `${i.title} ${i.text} ${i.who}`.toLowerCase().includes(needle)) : items)
    .sort((a, b) => new Date(b.at) - new Date(a.at) || b.id - a.id).slice(0, Math.max(1, Math.min(500, Number(limit) || 200)));
  for (const i of out) i.when_et = businessTime(i.at);
  return out;
}

// ---------- global search ----------
// One box across contacts, jobs and tasks. An exact Job ID match comes first; everything else is a LIKE on the
// fields people actually remember (name, phone, email, address, title). Each list is capped so a short term stays fast.
// hideMoney (#83): jobs come back with price_cents null for a role without money.view.
// W1.1 (D-A1-039): modes and filters. types narrows the search to some result kinds (contacts, jobs, tasks, photos, opportunities,
// invoices); match is contains (default), starts or exact; tag and status narrow the contacts only.
export const SEARCH_TYPES = ['contacts', 'jobs', 'tasks', 'photos', 'opportunities', 'invoices', 'documents', 'catalog'];
export const SEARCH_MATCH = ['contains', 'starts', 'exact'];
export async function globalSearch(scope, term, { limit = 20, hideMoney = false, types = null, match = 'contains', tag = '', status = '', recent = '' } = {}) {
  const t = String(term || '').trim().slice(0, 120);
  if (!t) return { q: '', contacts: [], jobs: [], tasks: [], photos: [], opportunities: [], invoices: [], documents: [], catalog: [], total: 0 };
  const picked = types == null || types === '' ? null : [].concat(typeof types === 'string' ? types.split(',') : types).map(x => String(x).trim()).filter(Boolean);
  if (picked && picked.some(x => !SEARCH_TYPES.includes(x))) fail(400, `Search ${SEARCH_TYPES.join(', ')}`);
  const want = k => !picked || !picked.length || picked.includes(k);
  const m = SEARCH_MATCH.includes(match) ? match : 'contains';
  const esc = t.replace(/[\\%_]/g, '\\$&');
  const like = m === 'exact' ? esc : m === 'starts' ? `${esc}%` : `%${esc}%`; const n = Math.max(1, Math.min(50, Number(limit) || 20));
  const tagWord = String(tag || '').trim().toLowerCase().slice(0, 50); const statusKey = String(status || '').trim().slice(0, 40);
  // This browser remembers up to 24 selected results, oldest first. FIELD gives the last one the highest rank.
  // The hint only participates in ordering; each result still passes the normal visibility predicates.
  const opened = String(recent).slice(-1000).split('.').slice(-24);
  const recentIds = kind => [0, ...opened.filter(key => key.startsWith(kind + '-'))
    .map(key => Number(key.slice(kind.length + 1))).filter(id => Number.isSafeInteger(id) && id > 0)];
  const ws = scope.workspaceId; const pid = scope.projectId;
  // r11-jobs: an assigned-only role finds only the contacts of its own jobs.
  const onlyContacts = await jobFilterSql(scope, 'vj.id');
  const mine = await contactOwnSql(scope, 'crm_contacts'); // W1.7 D-A1-129: only-my-contacts logins
  const contactGate = mine.sql + (onlyContacts.sql ? ` AND id IN (SELECT vj.contact_id FROM field_jobs vj WHERE vj.contact_id IS NOT NULL${onlyContacts.sql})` : '')
    + (tagWord ? ' AND EXISTS (SELECT 1 FROM crm_contact_tags tg WHERE tg.contact_id=crm_contacts.id AND tg.workspace_id=crm_contacts.workspace_id AND tg.tag=?)' : '') + (statusKey ? ' AND status_key=?' : '');
  const gateArgs = [...mine.args, ...onlyContacts.args, ...(tagWord ? [tagWord] : []), ...(statusKey ? [statusKey] : [])];
  const contacts = !want('contacts') ? [] : await q(`SELECT id, name, email, phone, phone_mobile, company, city, state, status_key FROM crm_contacts
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL
      AND (name LIKE ? OR email LIKE ? OR phone LIKE ? OR phone_mobile LIKE ? OR phone_work LIKE ? OR company LIKE ? OR address_line1 LIKE ? OR city LIKE ? OR description LIKE ?
        OR EXISTS (SELECT 1 FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id AND f.project_id=v.project_id
          WHERE v.record_id=crm_contacts.id AND v.workspace_id=crm_contacts.workspace_id AND v.project_id=crm_contacts.project_id
            AND f.object_type='contact' AND f.archived_at IS NULL AND f.field_type IN ('text','textarea','select') AND v.value_text LIKE ?))${contactGate}
    ORDER BY email=? DESC, FIELD(id, ?) DESC, name LIKE ? DESC, name LIMIT ?`, [ws, pid, like, like, like, like, like, like, like, like, like, like, ...gateArgs, t, recentIds('contacts'), `${esc}%`, n]);
  const onlyJobs = await jobFilterSql(scope, 'j.id'); const onlyTasks = await taskVisibilitySql(scope, 't', 'parent'); // BUG-002: assigned-only roles
  // Stress test #62: jobs also match on their TYPE (a trade word like "gutters" is how a user names the
  // work), and a trailing-s variant of the term is tried too ("gutters" finds "gutter" descriptions).
  const tAlt = /s$/i.test(t) && t.length > 3 ? t.slice(0, -1) : t;
  const likeAlt = m === 'exact' ? tAlt.replace(/[\\%_]/g, '\\$&') : m === 'starts' ? `${tAlt.replace(/[\\%_]/g, '\\$&')}%` : `%${tAlt.replace(/[\\%_]/g, '\\$&')}%`;
  const jobs = !want('jobs') ? [] : await q(`SELECT j.id, j.job_code, j.status, j.type, j.address, j.price_cents, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${await notTrashed('j')} AND (j.job_code LIKE ? OR j.address LIKE ? OR j.description LIKE ? OR j.type LIKE ? OR c.name LIKE ? OR j.job_code LIKE ? OR j.address LIKE ? OR j.description LIKE ? OR j.type LIKE ? OR c.name LIKE ?
      OR EXISTS (SELECT 1 FROM field_job_custom_values v JOIN field_job_custom_fields f ON f.id=v.field_id
        WHERE v.job_id=j.id AND f.workspace_id=j.workspace_id AND f.project_id=j.project_id AND f.archived_at IS NULL
          AND f.kind IN ('text','select') AND v.value LIKE ?))${onlyJobs.sql}
    ORDER BY j.job_code=? DESC, FIELD(j.id, ?) DESC, j.job_code LIKE ? DESC, j.updated_at DESC LIMIT ?`, [ws, pid, like, like, like, like, like, likeAlt, likeAlt, likeAlt, likeAlt, likeAlt, like, ...onlyJobs.args, t, recentIds('jobs'), `${esc}%`, n]);
  const tasks = !want('tasks') ? [] : await q(`SELECT t.id, t.title, t.due_at, t.completed_at, t.contact_id, t.job_id, c.name AS contact_name, j.job_code FROM crm_tasks t
    LEFT JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id AND c.project_id=t.project_id
    LEFT JOIN field_jobs j ON j.id=t.job_id AND j.workspace_id=t.workspace_id AND j.project_id=t.project_id
    LEFT JOIN crm_tasks parent ON parent.id=t.parent_task_id AND parent.workspace_id=t.workspace_id AND parent.project_id=t.project_id
    WHERE t.workspace_id=? AND t.project_id=? AND (t.contact_id IS NULL OR (c.id IS NOT NULL AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL))
      AND (t.job_id IS NULL OR (j.id IS NOT NULL AND j.archived_at IS NULL AND j.deleted_at IS NULL))
      AND (t.title LIKE ? OR t.description LIKE ?)${onlyTasks.sql} ORDER BY FIELD(t.id, ?) DESC, t.completed_at IS NOT NULL, t.due_at IS NULL, t.due_at LIMIT ?`, [ws, pid, like, like, ...onlyTasks.args, recentIds('tasks'), n]);
  if (hideMoney) { for (const j of jobs) j.price_cents = null; for (const k of tasks) k.title = maskMoneyText(k.title); } // #83 round 5: task titles quote amounts
  // BQ-33 (r11-jobs): photo captions and tags, opportunities, and invoice numbers (CRM invoices and A/R lines), each
  // behind the same job access: an assigned-only role sees photos on its jobs (and its own unfiled ones), deals and
  // invoices tied to its jobs only. Without money.view no amount comes back.
  const ph = await photoFilterSql(scope, 'p');
  const photos = !want('photos') ? [] : await q(`SELECT p.id, p.job_id, p.stage, p.caption, j.job_code FROM field_photos p LEFT JOIN field_jobs j ON j.id=p.job_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL AND (p.job_id IS NULL OR (j.id IS NOT NULL AND j.archived_at IS NULL AND j.deleted_at IS NULL))
      AND (p.caption LIKE ? OR EXISTS (SELECT 1 FROM field_photo_tags x JOIN field_tags xt ON xt.id=x.tag_id WHERE x.photo_id=p.id AND xt.name LIKE ?))${ph.sql}
    ORDER BY FIELD(p.id, ?) DESC, p.id DESC LIMIT ?`, [ws, pid, like, like, ...ph.args, recentIds('photos'), n]).catch(e => { if (e.errno === 1146) return []; throw e; });
  const onlyDeals = await jobFilterSql(scope, 'oj.id');
  const dealGate = onlyDeals.sql ? ` AND o.id IN (SELECT oj.opportunity_id FROM field_jobs oj WHERE oj.opportunity_id IS NOT NULL${onlyDeals.sql})` : '';
  const dealVis = await dealVisibilitySql(scope, 'o'); // W1.7 D-A1-129 (and the pipeline access rule)
  const opportunities = !want('opportunities') ? [] : await q(`SELECT o.id, o.title, o.status, o.amount_cents, o.contact_id, c.name AS contact_name, s.name AS stage_name FROM crm_opportunities o
    LEFT JOIN crm_contacts c ON c.id=o.contact_id LEFT JOIN crm_stages s ON s.id=o.stage_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND (o.title LIKE ? OR c.name LIKE ?)${dealGate}${dealVis.sql} ORDER BY FIELD(o.id, ?) DESC, o.id DESC LIMIT ?`, [ws, pid, like, like, ...onlyDeals.args, ...dealVis.args, recentIds('opportunities'), n]);
  const onlyDocs = await jobFilterSql(scope, 'd.field_job_id');
  const onlyAr = await jobFilterSql(scope, 'a.job_id');
  const docs = !want('invoices') ? [] : await q(`SELECT d.id, d.kind, d.number, d.status, d.total_cents, d.field_job_id AS job_id, j.job_code, c.name AS contact_name FROM crm_documents d
    LEFT JOIN crm_contacts c ON c.id=d.contact_id LEFT JOIN field_jobs j ON j.id=d.field_job_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.number LIKE ?
      AND (d.field_job_id IS NULL OR (j.id IS NOT NULL AND j.archived_at IS NULL AND j.deleted_at IS NULL))${onlyDocs.sql}
      ORDER BY d.number=? DESC, FIELD(d.id, ?) DESC, d.id DESC LIMIT ?`, [ws, pid, like, ...onlyDocs.args, t, recentIds('invoice'), n]);
  const arLines = !want('invoices') ? [] : await q(`SELECT a.id, a.invoice_no AS number, a.amount_cents AS total_cents, a.job_id, j.job_code FROM field_ar a JOIN field_jobs j ON j.id=a.job_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.invoice_no LIKE ? AND j.deleted_at IS NULL AND j.archived_at IS NULL${onlyAr.sql} ORDER BY a.invoice_no=? DESC, FIELD(a.id, ?) DESC, a.id DESC LIMIT ?`, [ws, pid, like, ...onlyAr.args, t, recentIds('ar'), n]);
  const exactInvoice = i => String(i.number).toLowerCase() === t.toLowerCase();
  const invoices = [...docs.map(d => ({ ...d, source: 'invoice' })), ...arLines.map(a => ({ ...a, kind: 'receivable', status: '', source: 'ar' }))]
    .sort((a, b) => Number(exactInvoice(b)) - Number(exactInvoice(a)) ||
      opened.lastIndexOf(`${b.source}-${b.id}`) - opened.lastIndexOf(`${a.source}-${a.id}`)).slice(0, n);
  if (hideMoney) { for (const o of opportunities) o.amount_cents = null; for (const i of invoices) i.total_cents = null; }
  let documents = [];
  if (want('documents') && await can(scope, 'documents.view')) {
    const assigned = await jobFilterSql(scope, 'd.job_id', { nullable: true });
    const owner = ['admin', 'owner'].includes(scope.role);
    documents = await q(`SELECT d.id, d.name, d.job_id, j.job_code FROM field_documents d
      LEFT JOIN field_jobs j ON j.id=d.job_id AND j.workspace_id=d.workspace_id AND j.project_id=d.project_id
      WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND d.name LIKE ?
        AND (d.job_id IS NULL OR (j.id IS NOT NULL AND j.archived_at IS NULL AND j.deleted_at IS NULL))
        ${owner ? '' : "AND d.access<>'owner'"}${assigned.sql}
      ORDER BY d.name=? DESC, FIELD(d.id, ?) DESC, d.created_at DESC, d.id DESC LIMIT ?`, [ws, pid, like, ...assigned.args, t, recentIds('documents'), n]);
  }
  const catalog = want('catalog') && !hideMoney && await can(scope, 'money.view')
    ? await q(`SELECT id, name, supplier FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1
        AND (supplier LIKE ? OR name LIKE ? OR sku LIKE ?) ORDER BY FIELD(id, ?) DESC, name, id LIMIT ?`,
      [ws, pid, like, like, like, recentIds('catalog'), n]) : [];
  const total = contacts.length + jobs.length + tasks.length + photos.length + opportunities.length + invoices.length + documents.length + catalog.length;
  return { q: t, contacts, jobs, tasks, photos, opportunities, invoices, documents, catalog, total, ...(hideMoney ? { money_hidden: true } : {}) };
}

// W1.1 (D-A1-041): what a contact's quick-view panel shows when opened from an appointment or an opportunity. A contact an
// assigned-only login may not see is 404, the same as in the global search. Amounts only with money.view (hideMoney).
export async function peekContact(scope, id, { hideMoney = false } = {}) {
  const cid = idOf(id, 'Contact');
  const only = await jobFilterSql(scope, 'vj.id');
  const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129
  const c = await one(`SELECT c.*, ou.name AS owner_name, COALESCE(pr.contact_type, 'Customer') AS contact_type,
      EXISTS (SELECT 1 FROM crm_contact_photos ph WHERE ph.contact_id=c.id AND ph.workspace_id=c.workspace_id) AS has_photo
    FROM crm_contacts c LEFT JOIN users ou ON ou.id=c.owner_id AND ou.workspace_id=c.workspace_id LEFT JOIN crm_contact_profile pr ON pr.contact_id=c.id AND pr.workspace_id=c.workspace_id
    WHERE c.id=? AND c.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL${only.sql ? ` AND c.id IN (SELECT vj.contact_id FROM field_jobs vj WHERE vj.contact_id IS NOT NULL${only.sql})` : ''}${mine.sql}`,
  [cid, scope.workspaceId, scope.projectId, ...only.args, ...mine.args]);
  if (!c) fail(404, 'Contact not found');
  const vis = await dealVisibilitySql(scope, 'o');
  const [tags, deals, appts, tasks, notes] = await Promise.all([
    tagsFor([cid]),
    q(`SELECT o.id, o.title, o.amount_cents, s.name AS stage_name FROM crm_opportunities o LEFT JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
      WHERE o.contact_id=? AND o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.status='open'${vis.sql} ORDER BY o.id DESC LIMIT 5`, [cid, scope.workspaceId, scope.projectId, ...vis.args]),
    config.crm?.calendarAccessAll === true // lane B D-A2-032: the next three this person may read on their calendars
      ? q("SELECT id, start_ms, status FROM crm_appointments WHERE contact_id=? AND workspace_id=? AND project_id=? AND status<>'cancelled' AND start_ms>=? ORDER BY start_ms LIMIT 50", [cid, scope.workspaceId, scope.projectId, Date.now() - 3600000]).then(async (rows) => (await (await import('./calendar-w32.js')).keepReadable(scope, rows)).slice(0, 3)).catch(() => [])
      : q("SELECT id, start_ms, status FROM crm_appointments WHERE contact_id=? AND workspace_id=? AND status<>'cancelled' AND start_ms>=? ORDER BY start_ms LIMIT 3", [cid, scope.workspaceId, Date.now() - 3600000]).catch(() => []),
    q('SELECT id, title, due_at FROM crm_tasks WHERE contact_id=? AND workspace_id=? AND project_id=? AND completed_at IS NULL ORDER BY due_at IS NULL, due_at LIMIT 3', [cid, scope.workspaceId, scope.projectId]).catch(() => []),
    q(`SELECT id, body, created_at FROM crm_notes WHERE contact_id=? AND workspace_id=? AND opportunity_id IS NULL${['owner', 'admin'].includes(scope.role) ? '' : ' AND (is_private=0 OR actor_id=?)'} ORDER BY id DESC LIMIT 3`,
      ['owner', 'admin'].includes(scope.role) ? [cid, scope.workspaceId] : [cid, scope.workspaceId, scope.userId ?? 0]).catch(() => []),
  ]);
  const ymd = v => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : '');
  return {
    id: Number(c.id), name: c.name, email: c.email || '', phone: c.phone || c.phone_mobile || '', company: c.company || '', city: [c.city, c.state].filter(Boolean).join(', '),
    status_key: c.status_key, contact_type: c.contact_type, owner_name: c.owner_name || '', birthday: ymd(c.birthday), has_photo: !!Number(c.has_photo),
    tags: tags.get(cid) || [],
    deals: deals.map(d => ({ id: Number(d.id), title: d.title, stage: d.stage_name || '', amount_cents: hideMoney ? null : Number(d.amount_cents) })),
    appointments: appts.map(a => ({ id: Number(a.id), start_ms: Number(a.start_ms), status: a.status })),
    tasks: tasks.map(t => ({ id: Number(t.id), title: hideMoney ? maskMoneyText(t.title) : t.title, due_at: t.due_at })),
    notes: notes.map(n => ({ id: Number(n.id), body: String(n.body).slice(0, 240), created_at: n.created_at })),
  };
}

// Contacts list rows with tags and the display name in the workspace's format.
export async function decorateContacts(scope, rows) {
  const settings = await workspaceSettings(scope);
  const tags = await tagsFor(rows.map(x => x.id));
  const ymd = v => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : '');
  const age = v => { const b = ymd(v); if (!b) return null; const t = new Date(); let a = t.getUTCFullYear() - Number(b.slice(0, 4)); if (t.getUTCMonth() + 1 < Number(b.slice(5, 7)) || (t.getUTCMonth() + 1 === Number(b.slice(5, 7)) && t.getUTCDate() < Number(b.slice(8, 10)))) a--; return a; };
  return rows.map(x => ({ ...x, tags: tags.get(x.id) || [], display_name: displayName(x, settings.display_name_format), address_line: addressLine(x), birthday_str: ymd(x.birthday), age: age(x.birthday) }));
}

// ---- r13-crm ----
// GHL #24: the rest of the contact's history in the same feed. Every source applies its own rules at the source:
// proposals, invoices and tasks on a job the login may not see (assigned-only roles) are left out; amounts are written
// as $ figures so contactFeed's hideMoney mask (no money.view) hides them before the search runs.
const dollars = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
async function timelineExtra(scope, id, want, items) {
  const ws = scope.workspaceId; const pid = scope.projectId;
  if (want('deal')) {
    const vis = await dealVisibilitySql(scope, 'o'); // r11-crm: an assigned-only login never sees a deal whose job is not theirs
    const rows = await q(`SELECT o.id, o.title, o.amount_cents, o.status, o.created_at, o.archived_at, s.name AS stage FROM crm_opportunities o LEFT JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
      WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=?${vis.sql} ORDER BY o.id DESC LIMIT 100`, [ws, pid, id, ...vis.args]);
    for (const r of rows) items.push({ kind: 'deal', id: r.id, at: r.created_at, title: 'Opportunity', text: `${r.title}${r.stage ? ` · ${r.stage}` : ''} · ${r.status || 'open'} · ${dollars(r.amount_cents)}${r.archived_at ? ' (archived)' : ''}`, who: '' });
  }
  if (want('proposal')) {
    const only = await jobFilterSql(scope, 'j.id');
    const rows = await q(`SELECT p.id, p.status, p.sent_at, p.signed_at, p.job_id, j.job_code, d.total_cents, d.created_at FROM field_proposals p JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id
      LEFT JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id
      WHERE p.workspace_id=? AND p.project_id=? AND j.contact_id=? AND p.deleted_at IS NULL${await notTrashed('j')}${only.sql} ORDER BY p.id DESC LIMIT 100`, [ws, pid, id, ...only.args]);
    for (const r of rows) {
      items.push({ kind: 'proposal', id: r.id, at: r.created_at || r.sent_at, title: `${r.job_code} · Proposal`, text: `Proposal ${r.status}${r.total_cents != null ? ` · ${dollars(r.total_cents)}` : ''}`, who: '', job_id: r.job_id });
      if (r.signed_at) items.push({ kind: 'proposal', id: r.id, at: r.signed_at, title: `${r.job_code} · Proposal signed`, text: 'Signed by the customer', who: '', job_id: r.job_id });
    }
  }
  if (want('invoice')) {
    const only = await jobFilterSql(scope, 'd.field_job_id', { nullable: true });
    const docs = await q(`SELECT d.id, d.kind, d.number, d.status, d.total_cents, d.paid_cents, d.created_at, d.field_job_id FROM crm_documents d
      WHERE d.workspace_id=? AND d.project_id=? AND d.contact_id=?${only.sql} ORDER BY d.id DESC LIMIT 100`, [ws, pid, id, ...only.args]);
    for (const r of docs) items.push({ kind: 'invoice', id: r.id, at: r.created_at, title: `${r.kind === 'estimate' ? 'Estimate' : r.kind === 'credit' ? 'Credit memo' : 'Invoice'} ${r.number || r.id}`, text: `${r.status} · total ${dollars(r.total_cents)} · paid ${dollars(r.paid_cents)}`, who: '', job_id: r.field_job_id });
    const pays = await q(`SELECT mp.id, mp.amount_cents, mp.method, mp.received_on, mp.created_at, mp.reversal_of, d.number, d.field_job_id FROM crm_manual_payments mp JOIN crm_documents d ON d.id=mp.document_id AND d.workspace_id=mp.workspace_id
      WHERE mp.workspace_id=? AND d.project_id=? AND d.contact_id=?${only.sql} ORDER BY mp.id DESC LIMIT 100`, [ws, pid, id, ...only.args]);
    for (const r of pays) items.push({ kind: 'invoice', id: r.id, at: r.created_at, title: r.reversal_of ? 'Payment reversed' : 'Payment recorded', text: `${dollars(r.amount_cents)} by ${r.method} on invoice ${r.number || ''}`.trim(), who: '', job_id: r.field_job_id });
  }
  if (want('message')) {
    const rows = await q(`SELECT m.id, m.channel, m.direction, m.status, m.subject, m.body, m.created_at, m.campaign_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
      WHERE m.workspace_id=? AND m.project_id=? AND v.contact_id=? ORDER BY m.id DESC LIMIT 100`, [ws, pid, id]);
    for (const r of rows) items.push({ kind: 'message', id: r.id, at: r.created_at, title: `${r.channel === 'sms' ? 'SMS' : r.channel === 'email' ? 'Email' : r.channel} ${r.direction} (${r.status})${r.campaign_id ? ' · campaign' : ''}`, text: `${r.subject ? `${r.subject}: ` : ''}${String(r.body || '').replace(/\s+/g, ' ').slice(0, 160)}`, who: '' });
  }
  if (want('form')) {
    const rows = await q(`SELECT s.id, s.created_at, f.title, f.form_type FROM crm_submissions s JOIN crm_forms f ON f.id=s.form_id AND f.workspace_id=s.workspace_id
      WHERE s.workspace_id=? AND s.project_id=? AND s.contact_id=? ORDER BY s.id DESC LIMIT 100`, [ws, pid, id]);
    for (const r of rows) items.push({ kind: 'form', id: r.id, at: r.created_at, title: r.form_type === 'survey' ? 'Survey submitted' : 'Form submitted', text: r.title, who: '' });
  }
  if (want('contract')) {
    const rows = await q('SELECT id, title, status, created_at, signed_at, signer_name FROM crm_contracts WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY id DESC LIMIT 100', [ws, pid, id]);
    for (const r of rows) {
      items.push({ kind: 'contract', id: r.id, at: r.created_at, title: 'Contract prepared', text: r.title, who: '' });
      if (r.signed_at) items.push({ kind: 'contract', id: r.id, at: r.signed_at, title: 'Contract signed', text: `${r.title} · signed by ${r.signer_name}`, who: '' });
    }
  }
  if (want('manual')) {
    const rows = await q(`SELECT a.id, a.kind, a.status, a.due_at, a.created_at, a.done_at, u.name AS assignee FROM crm_manual_actions a LEFT JOIN users u ON u.id=a.assignee_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.contact_id=? ORDER BY a.id DESC LIMIT 100`, [ws, pid, id]);
    for (const r of rows) items.push({ kind: 'manual', id: r.id, at: r.done_at || r.created_at, title: `Manual ${r.kind} ${r.status}`, text: `Due ${fmtDate(r.due_at)}`, who: r.assignee || '' });
  }
  if (want('deal')) {
    // KW Wave 1 F4: opportunity stage moves join the timeline. They live in their own log
    // (crm_opportunity_stage_moves, written by stage-moves.js when the log is on), not in
    // crm_activity, so the union reads them from there. Moves made while the log was off
    // were never recorded and cannot be shown — the same honesty as the conversion widget.
    const rows = await q(`SELECT mv.id, mv.moved_at, o.title AS deal_title, fs.name AS from_name, ts.name AS to_name
      FROM crm_opportunity_stage_moves mv
      JOIN crm_opportunities o ON o.id = mv.opportunity_id AND o.workspace_id = mv.workspace_id
      LEFT JOIN crm_stages fs ON fs.id = mv.from_stage_id AND fs.workspace_id = mv.workspace_id
      LEFT JOIN crm_stages ts ON ts.id = mv.to_stage_id AND ts.workspace_id = mv.workspace_id
      WHERE mv.workspace_id=? AND mv.project_id=? AND o.contact_id=? ORDER BY mv.moved_at DESC, mv.id DESC LIMIT 100`, [ws, pid, id]);
    for (const r of rows) items.push({ kind: 'deal', id: `move-${r.id}`, at: r.moved_at, title: 'Opportunity stage move', text: `${r.deal_title || 'Opportunity'}: ${r.from_name || 'New'} → ${r.to_name || ''}`.trim(), who: '' });
  }
}

// GHL #19: the Restore tab. Soft-deleted contacts (deleted_at from 132) listed for owner/admin; Restore clears the
// delete (and the archive the delete set) and writes an activity row. The email the delete cleared stays cleared
// (privacy); everything else on the record comes back, and the contact reappears in lists, CSV, REST and MCP.
export async function listDeletedContacts(scope, { limit = 200 } = {}) {
  return q(`SELECT c.id, c.name, c.phone, c.company, c.city, c.state, c.deleted_at, u.name AS deleted_by_name FROM crm_contacts c LEFT JOIN users u ON u.id=c.deleted_by AND u.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.deleted_at IS NOT NULL AND c.merged_into_id IS NULL ORDER BY c.deleted_at DESC, c.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Math.max(1, Math.min(500, Number(limit) || 200))]);
}
export async function listDeletedContactsForRun(scope, runId) {
  const { revisions, ...run } = await readBulkContactRun(reader, scope, runId);
  const ids = [...(revisions?.keys() || [])];
  if (!ids.length) return { ...run, tracked: revisions !== null, contacts: [] };
  const rows = await q(`SELECT c.id, c.name, c.phone, c.company, c.deleted_at, c.revision, u.name AS deleted_by_name
    FROM crm_contacts c LEFT JOIN users u ON u.id=c.deleted_by AND u.workspace_id=c.workspace_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.deleted_at IS NOT NULL AND c.merged_into_id IS NULL
      AND c.id IN (${ids.map(() => '?').join(',')})
    ORDER BY c.deleted_at DESC, c.id DESC`, [scope.workspaceId, scope.projectId, ...ids]);
  return { ...run, tracked: true, contacts: rows.filter(c => sameContactDeletion(revisions, c)) };
}
export async function restoreContact(scope, input) {
  return tx(async db => {
    const c = await db.get('SELECT id, name, revision, merged_into_id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NOT NULL FOR UPDATE', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Deleted contact not found');
    if (input.bulk_run !== undefined) {
      if (config.crm?.bulkJobs !== true) fail(404, 'Not available');
      const { revisions } = await readBulkContactRun(db, scope, input.bulk_run);
      if (c.merged_into_id != null || !sameContactDeletion(revisions, c)) fail(409, 'This contact is not currently deleted by that bulk run.');
    }
    await db.run('UPDATE crm_contacts SET deleted_at=NULL, deleted_by=NULL, archived_at=NULL, revision=revision+1 WHERE id=?', [c.id]);
    await activity(db, scope, 'contact.restored', c.id, `Contact "${c.name}" restored`);
    return { restored: true, id: Number(c.id) };
  });
}
