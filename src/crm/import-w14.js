// src/crm/import-w14.js — W1.4 imports: contacts (and the deals on the same rows) or deals only, from a CSV the person maps column by column.
// Preview changes nothing and saves the parsed rows; apply runs once and replays its saved result. Create, update or both, with a rule for
// empty cells. Optional address check per row, a row-by-row error report with codes, the import history, and guided presets that map the
// usual column headings of a HubSpot, Keap, Mailchimp or Salesforce export file (files only, no live connection).
// Every query carries workspace and project. Updates touch only rows the person may see (deals pass the assigned-only and pipeline rules);
// a row that fails any check is rejected with a code and never half-saved.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity, createContact, createOpportunity, dealVisibilitySql, ensurePipeline } from './store.js';
import { parseCsv, formulaSafe } from '../util/csv.js';
import { cleanExtraEmails, cleanExtraPhones, birthdayOf } from './contact-config.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded, withoutPlaceholderEmails } from './placeholder-email.js';
import { contactExtras } from './contacts-extra.js';
import { validateAddress } from './email-rules.js';
import { saveValuesTx, coerceValue } from './depth.js';
import { recordRun } from './import-runs.js'; // KW Wave 2 F8
import { levelOnPipeline, assertSingleDeal, hasFullAccess } from './pipeline-access.js';
import { saveSetting } from './auto-company.js';
import { can as teamCan } from '../field/team.js';
import { emitEvent } from './events.js';
import { recordStageMove } from './stage-moves.js'; // GHL parity lane D GHL-375: stage-move log (CRM_STAGE_MOVE_LOG only)
import { eOn } from './workflow-e13.js';

const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
export const MAX_BYTES = 1500000;
export const MAX_ROWS = 5000;
export const KINDS = ['contacts', 'deals'];
export const MODES = ['create', 'update', 'create_update'];
export const VERIFY = ['off', 'flag', 'reject'];
export const SOURCES = ['csv', 'hubspot', 'keap', 'mailchimp', 'salesforce'];
export const CONTACT_TARGETS = ['name', 'first_name', 'last_name', 'email', 'phone', 'company', 'tags', 'source', 'address_line1', 'address_line2', 'city', 'state', 'postal', 'country', 'birthday', 'extra_emails', 'extra_phones'];
export const DEAL_TARGETS = ['deal_id', 'contact_id', 'deal_title', 'deal_value', 'deal_pipeline', 'deal_stage', 'deal_close_date', 'deal_owner'];
export const ERROR_CODES = {
  E_COLUMNS: 'The row has a different number of cells than the header', E_NAME_REQUIRED: 'A name is required to make a contact', E_NAME_LONG: 'Name is longer than 160 characters',
  E_EMAIL_INVALID: 'Not an email address', E_EMAIL_UNVERIFIED: 'The address check found a problem', E_PHONE_LONG: 'Phone is longer than 40 characters', E_BIRTHDAY: 'Birthday is not a real YYYY-MM-DD date',
  E_EXTRA: 'Other emails or phones are not valid', E_ADDRESS: 'The address is not valid', E_TAGS: 'Too many tags, or one is too long', E_FIELD_INVALID: 'A custom field value is not valid',
  E_AMOUNT: 'The deal value is not an amount', E_DATE: 'The close date is not a real date', E_TITLE_REQUIRED: 'A deal name is required', E_PIPELINE_UNKNOWN: 'No pipeline with that name',
  E_STAGE_UNKNOWN: 'No stage with that name in the pipeline', E_PIPELINE_ACCESS: 'You need edit access to that pipeline to import deals into it', E_CONTACT_NOT_FOUND: 'No contact matches this row',
  E_OWNER_UNKNOWN: 'The owner is not a member of this workspace', E_DEAL_NOT_FOUND: 'No deal to update', E_DEAL_NOT_ALLOWED: 'You cannot change that deal',
  E_DUPLICATE_FILE: 'The same email appears earlier in the file', E_DUPLICATE_EXISTING: 'A contact with this email exists; it is kept as it is', E_SINGLE_DEAL: 'This contact already has a deal and the project allows one',
};

// ---------- column headings ----------
const GENERIC = {
  name: ['name', 'full name', 'contact name'], first_name: ['first name', 'first_name', 'firstname', 'given name'], last_name: ['last name', 'last_name', 'lastname', 'surname', 'family name'],
  email: ['email', 'email address', 'e-mail', 'e-mail address', 'primary email'], phone: ['phone', 'phone number', 'mobile', 'mobile phone', 'mobile phone number', 'phone 1', 'telephone', 'cell'],
  company: ['company', 'company name', 'organization', 'account name', 'business name', 'associated company'], tags: ['tags', 'tag', 'labels'], source: ['source', 'lead source'],
  address_line1: ['address', 'address 1', 'address line 1', 'street address', 'street address 1', 'mailing street', 'street'], address_line2: ['address 2', 'address line 2', 'street address 2'],
  city: ['city', 'mailing city'], state: ['state', 'state/region', 'state/province', 'mailing state/province', 'province', 'region'],
  postal: ['postal code', 'zip', 'zip code', 'postcode', 'mailing zip/postal code', 'zip/postal code'], country: ['country', 'country/region', 'mailing country'],
  birthday: ['birthday', 'date of birth', 'birth date', 'dob'], extra_emails: ['extra_emails', 'other emails', 'additional emails'], extra_phones: ['extra_phones', 'other phones', 'additional phones'],
  contact_id: ['contact id', 'contact_id'], deal_id: ['opportunity id', 'deal id', 'deal_id', 'opportunity_id'],
  deal_title: ['opportunity name', 'deal name', 'deal title', 'opportunity', 'deal'], deal_value: ['opportunity value', 'deal value', 'deal amount', 'amount', 'value'],
  deal_pipeline: ['pipeline', 'deal pipeline'], deal_stage: ['pipeline stage', 'deal stage', 'stage'], deal_close_date: ['close date', 'expected close date', 'closing date'],
  deal_owner: ['deal owner', 'opportunity owner', 'owner email'],
};
// Extra headings each export file is known for, tried before the generic list. Behaviour only; nothing is read from the other service.
export const PRESETS = {
  csv: { label: 'A CSV file', note: '', extra: {} },
  hubspot: { label: 'HubSpot export', note: 'Export contacts (and deals) from HubSpot as CSV. First Name, Last Name, Phone Number, Company Name, Deal Name, Deal Stage and Amount are mapped.', extra: { company: ['company name'], phone: ['phone number', 'mobile phone number'], deal_title: ['deal name'], deal_stage: ['deal stage'], deal_value: ['amount'], deal_owner: ['deal owner'] } },
  keap: { label: 'Keap export', note: 'Export contacts from Keap as CSV. Phone 1, Street Address 1 and Zip Code are mapped.', extra: { phone: ['phone 1'], address_line1: ['street address 1'], address_line2: ['street address 2'], postal: ['zip code'] } },
  mailchimp: { label: 'Mailchimp export', note: 'Export the audience from Mailchimp as CSV. Email Address, First Name, Last Name, Phone Number and Tags are mapped.', extra: { email: ['email address'], phone: ['phone number'], tags: ['tags'] } },
  salesforce: { label: 'Salesforce export', note: 'Export contacts or leads and opportunities as CSV. Account Name, Mailing fields, Opportunity Name, Stage and Close Date are mapped.', extra: { company: ['account name'], deal_title: ['opportunity name'], deal_stage: ['stage'], deal_close_date: ['close date'], address_line1: ['mailing street'], city: ['mailing city'], state: ['mailing state/province'], postal: ['mailing zip/postal code'] } },
};
const clean = (v) => String(v ?? '').replace(/^﻿/, '').trim().toLowerCase();

async function customFields(db, scope, object) {
  return db.all('SELECT id, field_key, label, field_type, options, required FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, object]);
}
// input.mapping {target: header} (also map_<target> form fields; map_cf_<key> / map_dcf_<key> for custom fields). '' means "find it for me", '-' means "skip".
export function mappingFrom(input) {
  const out = {};
  const m = input.mapping && typeof input.mapping === 'object' ? input.mapping : (typeof input.mapping === 'string' && input.mapping ? (() => { try { return JSON.parse(input.mapping); } catch { return fail(400, 'Mapping must be JSON'); } })() : {});
  for (const [k, v] of Object.entries(m)) if (v != null) out[String(k)] = String(v);
  for (const [k, v] of Object.entries(input)) if (k.startsWith('map_') && v != null && v !== '') out[k.slice(4).replace(/^(d?cf)_/, '$1:')] = String(Array.isArray(v) ? v[v.length - 1] : v);
  return out;
}
export function readHeaders(csv) {
  if (typeof csv !== 'string' || !csv.trim()) fail(400, 'Paste CSV text or choose a file');
  if (Buffer.byteLength(csv, 'utf8') > MAX_BYTES) fail(400, 'Import must be smaller than 1.5 MB');
  let rows; try { rows = parseCsv(csv, { maxBytes: MAX_BYTES, strictQuotes: true }); } catch (e) { fail(e.statusCode || 400, e.message); }
  if (rows.length < 2 || rows.length > MAX_ROWS + 1) fail(400, `Provide a header and 1-${MAX_ROWS} rows`);
  return rows;
}
export function resolveColumns(headers, mapping, source, cFields, dFields) {
  const preset = PRESETS[source] || PRESETS.csv;
  const col = {};
  const find = (target, extra = []) => {
    const asked = mapping[target] === undefined || mapping[target] === '' ? '' : clean(mapping[target]);
    if (asked === '-') return;
    if (asked) { const i = headers.indexOf(asked); if (i < 0) fail(400, `There is no column "${asked.slice(0, 40)}" to use for ${target}`); col[target] = i; return; }
    const names = [...(preset.extra[target] || []), ...(GENERIC[target] || []), ...extra];
    const i = headers.findIndex(h => names.includes(h));
    if (i >= 0 && !Object.values(col).includes(i)) col[target] = i;
  };
  for (const t of [...CONTACT_TARGETS, ...DEAL_TARGETS]) find(t);
  for (const f of cFields) find(`cf:${f.field_key}`, [clean(f.label), f.field_key]);
  for (const f of dFields) find(`dcf:${f.field_key}`, []);
  for (const k of Object.keys(mapping)) if (/^d?cf:/.test(k) && col[k] === undefined) find(k);
  return col;
}
const splitTags = (s) => String(s ?? '').split(/[;|,]/).map(t => t.trim().toLowerCase()).filter(Boolean);
const centsFrom = (raw) => { const s = String(raw).trim().replace(/^\$/, '').replace(/,/g, ''); if (!/^\d{1,12}(\.\d{1,2})?$/.test(s)) return null; return Math.round(Number(s) * 100); };
function dayFrom(raw) {
  const s = String(raw).trim(); let iso = null;
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s); if (m) iso = s;
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) iso = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  if (!iso || new Date(`${iso}T00:00:00Z`).toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

// Parse rows into values and per-row errors. No database. fields = { contact: [...], opportunity: [...] }.
export async function parseRows(rows, col, fields, { kind, verify = 'off' } = {}) {
  const out = []; const seenKey = rows[0].length;
  for (const [index, cells] of rows.slice(1).entries()) {
    const v = {}; const cf = {}; const dcf = {};
    for (const [t, i] of Object.entries(col)) { const raw = String(cells[i] ?? '').trim(); if (t.startsWith('dcf:')) dcf[t.slice(4)] = raw; else if (t.startsWith('cf:')) cf[t.slice(3)] = raw; else v[t] = raw; }
    const seen = (t) => col[t] !== undefined;
    let code = null; let warn = '';
    const bad = (c) => { if (!code) code = c; };
    if (cells.length !== seenKey) bad('E_COLUMNS');
    if (!v.name && (v.first_name || v.last_name)) v.name = [v.first_name, v.last_name].filter(Boolean).join(' ');
    if (v.name && v.name.length > 160) bad('E_NAME_LONG');
    if (v.email) {
      const classified = classifyEmail(v.email);
      if (classified.reason === 'invalid') bad('E_EMAIL_INVALID');
      else if (isPlaceholderReason(classified.reason)) { v.email_placeholder_reason = classified.reason; v.email_placeholder_raw = v.email; v.email = ''; }
      else v.email = classified.email;
    }
    if (v.phone && v.phone.length > 40) bad('E_PHONE_LONG');
    if (!code && v.birthday) { try { v.birthday = birthdayOf(v.birthday); } catch { bad('E_BIRTHDAY'); } }
    if (!code) { try {
      if (v.extra_emails) v.extra_emails = withoutPlaceholderEmails(cleanExtraEmails(v.extra_emails.replace(/;/g, ' '), v.email || null)).join(';');
      if (v.extra_phones) v.extra_phones = cleanExtraPhones(v.extra_phones.split(';'), v.phone || '').map(x => x.value).join(';');
    } catch { bad('E_EXTRA'); } }
    if (!code && ['address_line1', 'address_line2', 'city', 'state', 'postal', 'country'].some(k => v[k])) {
      try { contactExtras(Object.fromEntries(['address_line1', 'address_line2', 'city', 'state', 'postal', 'country'].filter(k => seen(k) && v[k] !== '').map(k => [k, v[k]]))); } catch { bad('E_ADDRESS'); }
    }
    if (!code && seen('tags')) { v.tags = splitTags(v.tags); if (v.tags.length > 30 || v.tags.some(t => t.length > 50)) bad('E_TAGS'); }
    if (!code && v.email && verify !== 'off') {
      // The offline address check (spelling, look-alike domains, throwaway services, shared role addresses). No network call per row.
      const syn = await validateAddress(v.email);
      if (syn.result === 'invalid') bad('E_EMAIL_UNVERIFIED'); else if (syn.result === 'risky') { if (verify === 'reject') bad('E_EMAIL_UNVERIFIED'); else warn = syn.reason; }
    }
    if (!code) for (const [k, raw] of Object.entries(cf)) { const f = fields.contact.find(x => x.field_key === k); if (raw === '') continue; try { coerceValue({ ...f, options: typeof f.options === 'string' ? JSON.parse(f.options) : f.options }, raw); } catch { bad('E_FIELD_INVALID'); } }
    if (!code) for (const [k, raw] of Object.entries(dcf)) { const f = fields.opportunity.find(x => x.field_key === k); if (!f || raw === '') continue; try { coerceValue({ ...f, options: typeof f.options === 'string' ? JSON.parse(f.options) : f.options }, raw); } catch { bad('E_FIELD_INVALID'); } }
    const hasDeal = !!(v.deal_title || v.deal_stage || v.deal_pipeline || v.deal_value || v.deal_id);
    if (!code && (kind === 'deals' || hasDeal)) {
      if (v.deal_value) { v.deal_cents = centsFrom(v.deal_value); if (v.deal_cents == null) bad('E_AMOUNT'); }
      if (v.deal_close_date) { v.deal_close = dayFrom(v.deal_close_date); if (!v.deal_close) bad('E_DATE'); }
    }
    out.push({ row: index + 2, value: { ...v, cf, dcf, hasDeal }, code, error: code ? ERROR_CODES[code] : null, warn });
  }
  return out;
}

// ---------- planning (reads only; apply re-plans inside its transaction) ----------
async function plan(db, scope, saved, rows) {
  const mode = saved.mode; const updateEmpty = saved.update_empty; const kind = saved.kind;
  const get = (sql, p) => db.get(sql, p); const all = (sql, p) => db.all(sql, p);
  const users = new Map((await all('SELECT id, email FROM users WHERE workspace_id=?', [scope.workspaceId])).map(u => [String(u.email).toLowerCase(), Number(u.id)]));
  let pipes = await all('SELECT id, name, is_default FROM crm_pipelines WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!pipes.length && (kind === 'deals' || rows.some(r => r.value.hasDeal))) { await ensurePipeline(scope); pipes = await all('SELECT id, name, is_default FROM crm_pipelines WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]); } // a new project has none until first use
  const stagesBy = new Map();
  for (const p of pipes) stagesBy.set(Number(p.id), await all('SELECT id, name FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [scope.workspaceId, p.id]));
  const vis = await dealVisibilitySql(scope, 'o');
  const seenEmail = new Set(); const out = [];
  const money = await teamCan(scope, 'money.view'); // a login without money.view never sets or clears a deal's value (it never sees one)
  for (const r of rows) {
    const v = r.value;
    if (!money) { v.deal_cents = undefined; v.deal_value = undefined; }
    const fin = (extra) => out.push({ ...r, ...extra });
    if (r.code) { fin({ disposition: 'rejected' }); continue; }
    const reject = (code) => fin({ disposition: 'rejected', code, error: ERROR_CODES[code] });
    // ----- the contact
    let contact = null;
    if (v.contact_id) contact = await get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [Number(v.contact_id) || 0, scope.workspaceId, scope.projectId]);
    if (!contact && v.email) contact = await get('SELECT * FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL', [scope.projectId, scope.workspaceId, v.email])
      || await get('SELECT * FROM crm_contacts WHERE project_id=? AND workspace_id=? AND deleted_at IS NULL AND merged_into_id IS NULL AND extra_emails LIKE ?', [scope.projectId, scope.workspaceId, `%"${v.email.replace(/[\\%_]/g, '\\$&')}"%`]);
    if (!contact && !v.email && v.phone && kind === 'deals') contact = await get('SELECT * FROM crm_contacts WHERE project_id=? AND workspace_id=? AND phone=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [scope.projectId, scope.workspaceId, v.phone]);
    let disposition; let set = null;
    if (kind === 'deals') {
      if (!contact) { reject('E_CONTACT_NOT_FOUND'); continue; }
      disposition = 'contact_kept';
    } else {
      if (v.email && seenEmail.has(v.email)) { fin({ disposition: 'duplicate', code: 'E_DUPLICATE_FILE', error: ERROR_CODES.E_DUPLICATE_FILE }); continue; }
      if (v.email) seenEmail.add(v.email);
      if (!contact) {
        if (mode === 'update') { fin({ disposition: 'skipped', error: 'No contact to update' }); continue; }
        if (!v.name) { reject('E_NAME_REQUIRED'); continue; }
        disposition = 'create';
      } else if (mode === 'create') { fin({ disposition: 'duplicate', code: 'E_DUPLICATE_EXISTING', error: ERROR_CODES.E_DUPLICATE_EXISTING, match_id: Number(contact.id) }); continue; }
      else {
        set = {};
        for (const k of ['name', 'phone', 'company']) if (v[k] !== undefined && (v[k] !== '' || (updateEmpty && k !== 'name')) && v[k] !== contact[k]) set[k] = v[k];
        if (v.email && v.email !== contact.email && !contact.email) set.email = v.email;
        for (const k of ['address_line1', 'address_line2', 'city', 'state', 'postal', 'country']) if (v[k] !== undefined && (v[k] !== '' || updateEmpty) && v[k] !== (contact[k] ?? '')) set[k] = v[k];
        const hasMore = (v.tags && v.tags.length) || Object.values(v.cf).some(x => x !== '' || updateEmpty) || (v.hasDeal);
        disposition = Object.keys(set).length || hasMore ? 'update' : 'unchanged';
      }
    }
    // ----- the deal on the same row
    let deal = null;
    if (kind === 'deals' || v.hasDeal) {
      if (!v.deal_title && !v.deal_id) { reject('E_TITLE_REQUIRED'); continue; }
      let pipe = null;
      if (v.deal_pipeline) { pipe = pipes.find(p => p.name.toLowerCase() === v.deal_pipeline.toLowerCase()); if (!pipe) { reject('E_PIPELINE_UNKNOWN'); continue; } }
      let existing = null;
      if (v.deal_id) {
        existing = await get(`SELECT o.*, s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [Number(v.deal_id) || 0, scope.workspaceId, scope.projectId, ...vis.args]);
        if (!existing) { reject('E_DEAL_NOT_FOUND'); continue; }
        if (contact && Number(existing.contact_id) !== Number(contact.id)) { reject('E_DEAL_NOT_ALLOWED'); continue; }
      } else if (contact && v.deal_title) {
        existing = await get(`SELECT o.*, s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.contact_id=? AND o.workspace_id=? AND o.project_id=? AND o.title=? AND o.archived_at IS NULL${vis.sql} ORDER BY o.id LIMIT 1`, [contact.id, scope.workspaceId, scope.projectId, v.deal_title, ...vis.args]);
      }
      const pipeId = pipe ? Number(pipe.id) : existing ? Number(existing.pipeline_id) : Number((pipes.find(p => p.is_default) || pipes[0] || {}).id || 0);
      let stage = null;
      if (v.deal_stage) { stage = (stagesBy.get(pipeId) || []).find(s => s.name.toLowerCase() === v.deal_stage.toLowerCase()); if (!stage) { reject('E_STAGE_UNKNOWN'); continue; } }
      // Importing creates, moves and rewrites deals, so it needs edit on the pipeline a deal lands in and, for an existing deal, on the pipeline it is in now.
      if (existing && await levelOnPipeline(scope, existing.pipeline_id) !== 'edit') { reject('E_DEAL_NOT_ALLOWED'); continue; }
      if (!pipeId) { reject('E_PIPELINE_UNKNOWN'); continue; }
      if (await levelOnPipeline(scope, pipeId) !== 'edit') { reject('E_PIPELINE_ACCESS'); continue; }
      let ownerId; if (v.deal_owner) { ownerId = users.get(v.deal_owner.toLowerCase()); if (!ownerId) { reject('E_OWNER_UNKNOWN'); continue; } }
      if (existing) {
        if (mode === 'create') { fin({ disposition: 'duplicate', code: 'E_DUPLICATE_EXISTING', error: 'A deal with this name exists on the contact; it is kept as it is', match_id: Number(existing.id) }); continue; }
        deal = { action: 'update', id: Number(existing.id), stage_id: stage ? Number(stage.id) : null, pipeline_id: pipeId, owner_id: ownerId };
      } else if (kind === 'deals' && mode === 'update') { reject('E_DEAL_NOT_FOUND'); continue; }
      else {
        if (!v.deal_title) { reject('E_TITLE_REQUIRED'); continue; }
        const stageId = stage ? Number(stage.id) : Number(((stagesBy.get(pipeId) || [])[0] || {}).id || 0);
        if (!stageId) { reject('E_STAGE_UNKNOWN'); continue; }
        if (contact) { try { await assertSingleDeal(db, scope, Number(contact.id), stageId); } catch (e) { if (!e.crm) throw e; reject('E_SINGLE_DEAL'); continue; } }
        deal = { action: 'create', stage_id: stageId, pipeline_id: pipeId, owner_id: ownerId };
      }
    }
    fin({ disposition: kind === 'deals' ? (deal?.action === 'update' ? 'update' : 'create') : disposition, set, match_id: contact ? Number(contact.id) : null, deal });
  }
  return out;
}
const COUNT_KEYS = ['create', 'update', 'unchanged', 'duplicate', 'skipped', 'rejected'];
const countsOf = (rows) => Object.fromEntries(COUNT_KEYS.map(k => [k, rows.filter(x => x.disposition === k).length]));
const errorsOf = (rows) => rows.filter(r => r.code).map(r => ({ row: r.row, code: r.code, message: r.error || ERROR_CODES[r.code] || '', email: r.value.email || '', name: r.value.name || '' }));
const warningsOf = (rows) => rows.filter(r => r.warn).map(r => ({ row: r.row, email: r.value.email, warning: r.warn }));
const view = (r) => ({ row: r.row, name: r.value.name || '', email: r.value.email || '', deal: r.value.deal_title || '', disposition: r.disposition, code: r.code || '', error: r.error || '', warning: r.warn || '' });

// ---------- preview and apply ----------
const OLD_HEADERS = ['name', 'email', 'phone', 'company', 'extra_emails', 'extra_phones', 'birthday'];
const LEGACY_KEYS = ['mapping', 'kind', 'source', 'mode', 'update_empty', 'verify_emails', 'auto_company', 'filename'];
// input: csv, kind (contacts | deals), source (preset), mapping, mode, update_empty, verify_emails (off | flag | reject), auto_company, filename.
// A call with only `csv` keeps the first importer's answer: counts of create, duplicate and rejected, and the result created, duplicate, rejected.
export async function previewImport(scope, input) {
  const optsGiven = LEGACY_KEYS.some(k => input[k] !== undefined && input[k] !== '') || Object.keys(input).some(k => k.startsWith('map_'));
  const kind = KINDS.includes(input.kind) ? input.kind : 'contacts';
  const source = SOURCES.includes(input.source) ? input.source : 'csv';
  const mode = MODES.includes(input.mode) ? input.mode : 'create';
  const verify = VERIFY.includes(input.verify_emails) ? input.verify_emails : bool(input.verify_emails) ? 'flag' : 'off';
  const rows = readHeaders(input.csv);
  const headers = rows[0].map(clean);
  const legacy = !optsGiven && headers.every(h => OLD_HEADERS.includes(h)); // the first importer's own columns, nothing else
  if (new Set(headers).size !== headers.length) fail(400, 'Column names must be unique');
  const db = { all: q, get: one };
  const cF = await customFields(db, scope, 'contact'); const dF = await customFields(db, scope, 'opportunity');
  const col = resolveColumns(headers, mappingFrom(input), source, cF, dF);
  const needsId = kind === 'deals' ? ['contact_id', 'email', 'phone'].some(t => col[t] !== undefined) : (col.email !== undefined || col.name !== undefined || col.first_name !== undefined);
  if (!needsId) fail(400, kind === 'deals' ? 'Map a column that finds the contact: contact id, email or phone' : 'The file needs a name or an email column');
  if (kind === 'deals' && col.deal_title === undefined && col.deal_id === undefined) fail(400, 'Map the deal name column');
  const parsed = await parseRows(rows, col, { contact: cF, opportunity: dF }, { kind, verify });
  const saved = { v: 2, kind, source, mode, update_empty: bool(input.update_empty), verify, auto_company: input.auto_company === undefined || input.auto_company === '' ? null : bool(input.auto_company), legacy, mapped: Object.fromEntries(Object.entries(col).map(([t, i]) => [t, headers[i]])), rows: parsed };
  const planned = await plan(db, scope, saved, parsed);
  const counts = countsOf(planned); const errors = errorsOf(planned);
  const filename = String(input.filename ?? '').replace(/[^\w .-]/g, '').slice(0, 160);
  const r = await q('INSERT INTO crm_import_batches (workspace_id, project_id, created_by, rows_json, kind, source, row_count, filename, errors_json) VALUES (?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, scope.userId ?? 0, JSON.stringify(saved), kind, source, parsed.length, filename, JSON.stringify(errors)]);
  const body = { id: Number(r.insertId), kind, source, mode, mapped: saved.mapped, headers: rows[0].map(h => String(h).replace(/^﻿/, '').trim()), rows: planned.slice(0, 100).map(view), errors: errors.slice(0, 100), error_count: errors.length, warnings: warningsOf(planned).slice(0, 100), total: parsed.length };
  if (legacy) return { ...body, rows: planned.map(x => ({ row: x.row, value: x.value, error: x.error, disposition: x.disposition })), counts: { create: counts.create, duplicate: counts.duplicate, rejected: counts.rejected } };
  return { ...body, counts };
}
export async function applyImport(scope, input) {
  if (!bool(input.confirm)) fail(400, 'Confirm the import');
  return tx(async db => {
    const batch = await db.get('SELECT * FROM crm_import_batches WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.batch_id, 'Import'), scope.workspaceId, scope.projectId]);
    let saved; try { saved = batch && JSON.parse(batch.rows_json); } catch { saved = null; }
    if (!batch || !saved || saved.v !== 2) fail(404, 'Import not found');
    if (batch.status === 'applied') return JSON.parse(batch.result_json);
    if (batch.status !== 'preview') fail(409, 'Import is no longer available');
    const rows = await plan(db, scope, saved, saved.rows);
    const result = { created: 0, updated: 0, unchanged: 0, duplicate: 0, skipped: 0, rejected: 0, deals_created: 0, deals_updated: 0, companies_created: 0 };
    const autoOpt = saved.auto_company === null ? undefined : saved.auto_company;
    const companiesBefore = Number((await db.get('SELECT COUNT(*) AS n FROM crm_companies WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    const applyErrors = [];
    for (const r of rows) {
      const v = r.value;
      if (r.disposition === 'duplicate' || r.disposition === 'skipped' || r.disposition === 'rejected' || r.disposition === 'unchanged') { result[r.disposition]++; if (r.code && r.disposition === 'rejected') applyErrors.push({ row: r.row, code: r.code, message: r.error, email: v.email || '', name: v.name || '' }); continue; }
      let contactId = r.match_id;
      if (saved.kind === 'contacts') {
        if (r.disposition === 'create') {
          const c = await createContact(db, scope, { name: v.name, email: v.email || '', phone: v.phone || '', company: v.company || '', source: v.source || 'import', auto_company: autoOpt });
          contactId = Number(c.id); result.created++;
          if (v.email_placeholder_reason) await recordPlaceholderIfNeeded(db, scope, contactId, { email: null, reason: v.email_placeholder_reason }, v.email_placeholder_raw);
          if (eOn('workflowProspectImport')) await emitEvent(db, scope, 'prospect_generated', contactId, { source: 'import', prospect_id: String(batch.id) }); // lane E GHL-454
          const ex = {}; for (const k of ['address_line1', 'address_line2', 'city', 'state', 'postal', 'country']) if (v[k]) ex[k] = v[k];
          await finishContact(db, scope, contactId, v, ex, true, false);
        } else {
          const set = r.set || {};
          if (Object.keys(set).length) {
            const sql = Object.keys(set).map(k => `${k}=?`).join(', ');
            await db.run(`UPDATE crm_contacts SET ${sql}, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`, [...Object.values(set), contactId, scope.workspaceId, scope.projectId]);
          }
          await finishContact(db, scope, contactId, v, {}, false, saved.update_empty);
          result.updated++;
        }
      }
      if (r.deal) {
        const d = r.deal;
        if (d.action === 'create') {
          const o = await createOpportunity(db, scope, { contact_id: contactId, stage_id: d.stage_id, title: v.deal_title, amount_cents: v.deal_cents ?? 0 });
          const upd = []; const args = [];
          if (d.owner_id) { upd.push('assignee_id=?'); args.push(d.owner_id); }
          if (v.deal_close) { upd.push('close_date=?'); args.push(v.deal_close); }
          if (upd.length) await db.run(`UPDATE crm_opportunities SET ${upd.join(', ')} WHERE id=? AND workspace_id=?`, [...args, o.id, scope.workspaceId]);
          await dealFields(db, scope, o.id, v.dcf, false);
          result.deals_created++;
          if (saved.kind === 'deals') result.created++;
        } else {
          const upd = ['updated_at=CURRENT_TIMESTAMP(3)']; const args = [];
          if (v.deal_title && saved.kind === 'deals' && !v.deal_id) { /* matched by name: keep it */ } else if (v.deal_title) { upd.push('title=?'); args.push(v.deal_title); }
          if (v.deal_cents != null || (v.deal_value === '' && saved.update_empty && v.deal_value !== undefined)) { upd.push('amount_cents=?'); args.push(v.deal_cents ?? 0); }
          if (v.deal_close) { upd.push('close_date=?'); args.push(v.deal_close); } else if (v.deal_close_date === '' && saved.update_empty) upd.push('close_date=NULL');
          if (d.owner_id) { upd.push('assignee_id=?'); args.push(d.owner_id); }
          await db.run(`UPDATE crm_opportunities SET ${upd.join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...args, d.id, scope.workspaceId, scope.projectId]);
          if (d.stage_id && (await db.run('UPDATE crm_opportunities SET stage_id=?, stage_changed_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND stage_id<>?', [d.stage_id, d.id, scope.workspaceId, scope.projectId, d.stage_id])).affectedRows) await recordStageMove(db, scope, { dealId: d.id, from: null, to: d.stage_id, source: 'import' }); // GHL-375: the stage it left is not read here, so it is logged as not known
          await dealFields(db, scope, d.id, v.dcf, saved.update_empty);
          result.deals_updated++;
          if (saved.kind === 'deals') result.updated++;
        }
      }
    }
    result.companies_created = Number((await db.get('SELECT COUNT(*) AS n FROM crm_companies WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) - companiesBefore;
    if (saved.legacy) { const legacy = { created: result.created, duplicate: result.duplicate, rejected: result.rejected }; await finish(db, batch, scope, legacy, applyErrors); return legacy; }
    await finish(db, batch, scope, result, applyErrors);
    return result;
  });
}
async function finish(db, batch, scope, result, applyErrors) {
  await recordRun(scope, { source: 'csv', file_name: batch.filename, rows_in: batch.row_count, created: result.created, updated: result.updated, skipped: (result.duplicate || 0) + (result.skipped || 0), failed: result.rejected || 0, batch_id: batch.id }, db); // KW Wave 2 F8
  await db.run("UPDATE crm_import_batches SET status='applied', result_json=?, applied_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [JSON.stringify(result), batch.id, scope.workspaceId, scope.projectId]);
  await activity(db, scope, 'contacts.imported', batch.id, Object.entries(result).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join('; ') || 'nothing changed');
}
async function finishContact(db, scope, contactId, v, ex, creating, updateEmpty) {
  const sets = []; const args = [];
  if (v.extra_emails || v.extra_phones || v.birthday) {
    if (v.extra_emails) { sets.push('extra_emails=?'); args.push(JSON.stringify(v.extra_emails.split(';'))); }
    if (v.extra_phones) { sets.push('extra_phones=?'); args.push(JSON.stringify(v.extra_phones.split(';').map(value => ({ value })))); }
    if (v.birthday) { sets.push('birthday=?'); args.push(v.birthday); }
  }
  if (creating) for (const [k, val] of Object.entries(ex)) { sets.push(`${k}=?`); args.push(val); }
  else for (const k of ['address_line1', 'address_line2', 'city', 'state', 'postal', 'country']) if (v[k] !== undefined && (v[k] !== '' || updateEmpty)) { sets.push(`${k}=?`); args.push(v[k]); }
  if (sets.length) await db.run(`UPDATE crm_contacts SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...args, contactId, scope.workspaceId, scope.projectId]);
  if (v.tags && v.tags.length) for (const t of v.tags) {
    const ins = await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, contactId, t]);
    if (ins.affectedRows) await emitEvent(db, scope, 'contact_tag', contactId, { tag: t, change: 'added' });
  }
  const values = {};
  for (const [k, raw] of Object.entries(v.cf || {})) if (raw !== '' || updateEmpty) values[k] = raw;
  if (Object.keys(values).length) await saveValuesTx(db, scope, 'contact', contactId, values);
}
async function dealFields(db, scope, dealId, dcf, updateEmpty) {
  const values = {}; for (const [k, raw] of Object.entries(dcf || {})) if (raw !== '' || updateEmpty) values[k] = raw;
  if (Object.keys(values).length) await saveValuesTx(db, scope, 'opportunity', dealId, values);
}

// ---------- history and the error report ----------
export async function listImports(scope, { limit = 50 } = {}) {
  const rows = await q(`SELECT b.id, b.kind, b.source, b.status, b.row_count, b.filename, b.created_at, b.applied_at, b.result_json, b.errors_json, u.name AS author
    FROM crm_import_batches b LEFT JOIN users u ON u.id=b.created_by AND u.workspace_id=b.workspace_id WHERE b.workspace_id=? AND b.project_id=? ORDER BY b.id DESC LIMIT ${Math.min(Math.max(Number(limit) || 50, 1), 200)}`, [scope.workspaceId, scope.projectId]);
  return rows.map(b => { let result = null; let errs = []; try { result = b.result_json ? JSON.parse(b.result_json) : null; } catch { result = null; } try { errs = b.errors_json ? JSON.parse(b.errors_json) : []; } catch { errs = []; }
    return { id: Number(b.id), kind: b.kind, source: b.source, status: b.status, rows: Number(b.row_count), filename: b.filename, author: b.author || '', created_at: b.created_at, applied_at: b.applied_at, result, errors: errs.length }; });
}
const cell = (v) => `"${formulaSafe(String(v ?? '')).replaceAll('"', '""')}"`;
// The row-by-row error list of one import as CSV: row, code, message, name, email. Empty list = header only.
export async function errorReport(scope, batchId) {
  const b = await one('SELECT id, errors_json, rows_json, status FROM crm_import_batches WHERE id=? AND workspace_id=? AND project_id=?', [idOf(batchId, 'Import'), scope.workspaceId, scope.projectId]);
  if (!b) fail(404, 'Import not found');
  let errs = []; try { errs = b.errors_json ? JSON.parse(b.errors_json) : []; } catch { errs = []; }
  const head = ['row', 'code', 'message', 'name', 'email'];
  return { filename: `import-${b.id}-errors.csv`, count: errs.length, csv: [head.map(cell).join(','), ...errs.map(e => [e.row, e.code, e.message, e.name, e.email].map(cell).join(','))].join('\r\n') };
}

// Owner or admin only (checked on the loaded user, not on the role in the scope). input: on, exclude (domains, one per line or comma separated).
export async function saveAutoCompany(scope, input) {
  if (!await hasFullAccess(scope)) fail(403, 'Only an owner or admin can change this.');
  return saveSetting(scope, { on: bool(input.on), exclude: input.exclude });
}
