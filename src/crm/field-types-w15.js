// src/crm/field-types-w15.js — W1.5 custom field types and rules (D-A1-071, D-A1-010):
//   datetime   a date with a time of day, kept as YYYY-MM-DDTHH:MM (the workspace's local clock; no zone is guessed)
//   richtext   formatted text; the HTML is cleaned on save (the email builder's allow-list sanitizer) and cleaned again on every render
//   user       one member of this workspace, kept as the user's id
//   file       one uploaded file per record (src/crm/field-files-w15.js); the value is "<file id>|<file name>" and only the upload makes it
//   signature  one drawn signature image per record (same table and rules as file)
//   url        may carry domain rules: only these domains (url_allow) and never these (url_block)
//   select     a choice can carry an image address (option_images); the page then shows the choices as pictures
// Unique fields (D-A1-010): a custom-record field can be marked unique; a second record with the same value is refused on every path that
// saves a value (page, bulk, import, API, MCP, workflow), because they all end in saveValuesTx. Writers of one unique field take that field's
// row lock first, so two saves at the same moment cannot both pass the check.
import { fail } from './store.js';
import { sanitizeHtml, safeUrl } from './email-builder.js';

export const NEW_TYPES = ['datetime', 'richtext', 'user', 'file', 'signature'];
export const FILE_TYPES = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv']; // no html, md or svg: nothing here can run as a page
export const FILE_FIELD_MAX_BYTES = 10 * 1024 * 1024;
export const SIGNATURE_MAX_BYTES = 300 * 1024;
export const UNIQUE_TYPES = ['text', 'textarea', 'number', 'email', 'url', 'currency'];
export const MAX_UNIQUE_PER_TYPE = 10;
export const RICHTEXT_MAX = 20000;
const MAX_DOMAINS = 20;
const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(/[\n,]/));
const parseJson = (v) => { if (v == null || v === '') return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
export const configOf = (f) => { const c = parseJson(f.config); return c && typeof c === 'object' && !Array.isArray(c) ? c : {}; };

// A domain such as "example.com" (no scheme, no path). An address pasted with one is reduced to its host.
function domainOf(raw) {
  let d = String(raw ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '');
  if (!d) return '';
  if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(d)) fail(400, `"${String(raw).trim().slice(0, 60)}" is not a domain such as example.com`);
  return d;
}
const domains = (v) => { const out = [...new Set(list(v).map(domainOf).filter(Boolean))]; if (out.length > MAX_DOMAINS) fail(400, `Use up to ${MAX_DOMAINS} domains`); return out; };
function optionImages(v, options) {
  let src = parseJson(v);
  if (src == null && typeof v === 'string' && v.trim()) { // "Choice = https://…" one per line
    src = {}; for (const line of v.split(/\r?\n/)) { const i = line.indexOf('='); if (i > 0) src[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  if (!src || typeof src !== 'object' || Array.isArray(src)) return {};
  const out = {};
  for (const [name, url] of Object.entries(src)) {
    if (!url) continue;
    if (!options.includes(name)) fail(400, `"${String(name).slice(0, 60)}" is not one of the dropdown's choices`);
    const safe = safeUrl(url); if (!safe || safe.length > 500) fail(400, `The image for "${String(name).slice(0, 60)}" must be a web address (http or https)`);
    out[name] = safe;
  }
  return out;
}
// The config a field is saved with, from the form or API input and the field's current config. Only keys that belong to the type are kept.
export function buildConfig(type, input, options, current = {}) {
  const cfg = { ...current };
  const has = (k) => input[k] !== undefined;
  if (type === 'url') {
    if (has('url_allow')) { const d = domains(input.url_allow); if (d.length) cfg.url_allow = d; else delete cfg.url_allow; }
    if (has('url_block')) { const d = domains(input.url_block); if (d.length) cfg.url_block = d; else delete cfg.url_block; }
    if (cfg.url_allow && cfg.url_block) { const both = cfg.url_allow.filter((d) => cfg.url_block.includes(d)); if (both.length) fail(400, `${both[0]} is both allowed and blocked`); }
  }
  if (type === 'select' && (has('option_images') || has('option_images_text'))) {
    const images = optionImages(has('option_images') ? input.option_images : input.option_images_text, options || []);
    if (Object.keys(images).length) cfg.option_images = images; else delete cfg.option_images;
  }
  if (type === 'select' && cfg.option_images && options) for (const k of Object.keys(cfg.option_images)) if (!options.includes(k)) delete cfg.option_images[k]; // a renamed choice loses its picture
  if (type === 'file' && has('accept')) {
    const ext = [...new Set(list(input.accept).map((e) => String(e).trim().toLowerCase().replace(/^\./, '')).filter(Boolean))];
    if (ext.some((e) => !FILE_TYPES.includes(e))) fail(400, `Allowed file types: ${FILE_TYPES.join(', ')}`);
    if (ext.length) cfg.accept = ext; else delete cfg.accept;
  }
  return Object.keys(cfg).length ? cfg : null;
}

// The URL domain rule of a url field: allowed list (when set) and block list. A subdomain follows its domain.
export function checkUrlRules(field, value) {
  const cfg = configOf(field);
  if (!cfg.url_allow && !cfg.url_block) return;
  let host = '';
  try { host = new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch { fail(400, `${field.label} must be a web address`); }
  const under = (d) => host === d || host.endsWith(`.${d}`);
  if (cfg.url_block?.some(under)) fail(400, `${field.label} cannot be an address on ${host}`);
  if (cfg.url_allow && !cfg.url_allow.some(under)) fail(400, `${field.label} must be an address on ${cfg.url_allow.join(', ')}`);
}

// Pure value rules for the new types. Returns the stored text, or null when empty.
export function coerceNew(field, v) {
  switch (field.field_type) {
    case 'datetime': {
      const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(String(v));
      const d = m ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:00Z`) : null;
      const ok = d && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 16) === `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
      if (!ok) fail(400, `${field.label} must be a date and time`);
      return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
    }
    case 'richtext': {
      const raw = String(v);
      if (raw.length > RICHTEXT_MAX * 2) fail(400, `${field.label} is too long`);
      const clean = sanitizeHtml(raw, { maxLength: RICHTEXT_MAX });
      if (clean.length > RICHTEXT_MAX) fail(400, `${field.label} is too long`);
      return clean.replace(/<[^>]*>/g, '').replace(/&nbsp;|\s/g, '') === '' && !/<img\b/i.test(clean) ? null : clean;
    }
    case 'user': if (!/^\d{1,12}$/.test(String(v))) fail(400, `Choose a person for ${field.label}`); return String(Number(v));
    case 'file': case 'signature': fail(400, `${field.label} is set by uploading ${field.field_type === 'signature' ? 'a signature' : 'a file'}`); return null;
    default: return undefined;
  }
}

// Checks that need the database. `db` is the open transaction; `recordId` is the record being saved.
export async function checkStored(db, scope, field, value, recordId) {
  if (field.field_type === 'user' && !await db.get('SELECT id FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [Number(value), scope.workspaceId])) fail(400, `${field.label}: that person is not a member of this workspace`);
  if (Number(field.is_unique)) {
    await db.get('SELECT id FROM crm_custom_fields WHERE id=? AND workspace_id=? FOR UPDATE', [field.id, scope.workspaceId]); // one writer of this field at a time
    // a locking read: it sees what another writer committed while this one waited for the lock (a plain read would use this transaction's older snapshot)
    const dup = await db.get('SELECT record_id FROM crm_custom_field_values WHERE field_id=? AND workspace_id=? AND project_id=? AND value_text=? AND record_id<>? LIMIT 1 FOR UPDATE', [field.id, scope.workspaceId, scope.projectId, value, recordId]);
    if (dup) fail(409, `A record with the same ${field.label} already exists`);
  }
}

// Mark a custom-record field unique, or take the mark off. Owner or admin. Turning it on refuses while two records already share a value.
export async function setUnique(db, scope, field, on) {
  if (!on) return 0;
  if (!/^o\d{1,12}$/.test(String(field.object_type))) fail(400, 'Unique fields are for custom record types');
  if (!UNIQUE_TYPES.includes(field.field_type)) fail(400, `A ${field.field_type} field cannot be unique. Use ${UNIQUE_TYPES.join(', ')}.`);
  const used = Number((await db.get('SELECT COUNT(*) AS n FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND is_unique=1 AND archived_at IS NULL AND id<>?', [scope.workspaceId, scope.projectId, field.object_type, field.id])).n);
  if (used >= MAX_UNIQUE_PER_TYPE) fail(409, `A record type takes up to ${MAX_UNIQUE_PER_TYPE} unique fields`);
  const dup = await db.get('SELECT value_text, COUNT(*) AS n FROM crm_custom_field_values WHERE field_id=? AND workspace_id=? GROUP BY value_text HAVING COUNT(*)>1 LIMIT 1', [field.id, scope.workspaceId]);
  if (dup) fail(409, `Two records already have the same ${field.label} ("${String(dup.value_text).slice(0, 40)}"). Change one first.`);
  return 1;
}
export { bool as flag };
