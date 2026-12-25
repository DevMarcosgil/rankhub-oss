// Public lead intake for the WordPress form relay.
// POST /api/public/intake verifies HMAC-SHA256 over timestamp.nonce.rawBody, then writes one new_lead.
// Secrets are read from MG_INTAKE_SECRETS_JSON only. They are never logged, never taken from argv, and never written to a file.
// Consent evidence stays on public_intake_leads until consent_retain_until (five years). Logs are stdout only, for 90 days, with no PII.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, createContact, createOpportunity, insertNote, CrmError } from './store.js';
import { journeyPipelineIn } from '../journey-sync.js';
import { consumeRateLimit } from '../security.js';
import { toE164 } from './phone/rules.js';
import { recipientZone } from './intake-zones.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';

export const CONSENT_VERSION = 'sms-v2-2026-11-10-compliance';
export const CONSENT_RETAIN_YEARS = 5;
export const INQUIRY_MONTHS = 3;
export const LOG_RETAIN_DAYS = 90;
export const MAX_BODY_BYTES = 64 * 1024;
export const CONSENT_BASES = ['pewc_checkbox', 'sms-request-only', 'callback-only'];
export const ATTRIBUTION_KEYS = [
  'soi_gclid', 'soi_gbraid', 'soi_wbraid',
  'soi_utm_source', 'soi_utm_medium', 'soi_utm_campaign', 'soi_utm_term', 'soi_utm_content',
  'soi_landing_page', 'soi_first_touch_at', 'soi_click_ts', 'soi_referrer', 'soi_site_key',
];

// The secret for a host authorizes only this brand and site id. A signed body that names another brand is refused.
export const SITES = {
  'acmeroofing.example': { site_key: 'crr', brand: 'crr', entity_named: 'Acme Roofing', vertical: 'trades' },
  'centralbathroomremodel.com': { site_key: 'cbr', brand: 'cbr', entity_named: 'Central Bathroom Remodel', vertical: 'trades' },
  'acmerepair.example': { site_key: 'cps', brand: 'cps', entity_named: 'Acme Property Services', vertical: 'trades' },
  'acmefacilities.example': { site_key: 'cpsky', brand: 'cps', entity_named: 'Acme Property Services', vertical: 'trades' },
  'acmeproperty.example': { site_key: 'realty', brand: 'realty', entity_named: 'Workspace Owner, REALTOR®, Keller Williams Commonwealth', vertical: 'realty' },
  'acmelistings.example': { site_key: 'fslex', brand: 'realty', entity_named: 'Workspace Owner, REALTOR®, Keller Williams Commonwealth', vertical: 'realty' },
  'acmelistings.example': { site_key: 'gorge', brand: 'gorge', entity_named: 'Workspace Owner, REALTOR®, Keller Williams Commonwealth', vertical: 'realty' },
  'acmetrees-south.example': { site_key: 'richmond-tree', brand: 'fleet-richmond-tree', entity_named: 'Richmond Tree Pros, operated by Acme Roofing', vertical: 'trades' },
  'acmetrees.example': { site_key: 'frankfort-tree', brand: 'fleet-frankfort-tree', entity_named: 'Frankfort Tree Pros, operated by Acme Roofing', vertical: 'trades' },
  'acmedecks.example': { site_key: 'danville-deck', brand: 'fleet-danville-deck', entity_named: 'Danville Deck Builders, operated by Acme Roofing', vertical: 'trades' },
  'acmemasonry.example': { site_key: 'lexington-masonry', brand: 'fleet-lexington-masonry', entity_named: 'Lexington Masonry Pros, operated by Acme Roofing', vertical: 'trades' },
  'acmecommercialroof.example': { site_key: 'winchester-roof', brand: 'fleet-winchester-roof', entity_named: 'Winchester Commercial Roofing, operated by Acme Roofing', vertical: 'trades' },
};

const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/;
const HEX64 = /^[a-f0-9]{64}$/i;

export function normalizeSite(site) {
  let s = String(site || '').trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  if (s.startsWith('www.')) s = s.slice(4);
  return s;
}

export function siteFor(host) {
  const h = normalizeSite(host);
  const row = SITES[h];
  return row ? { host: h, ...row } : null;
}

export function excludedHost(host) {
  const h = normalizeSite(host);
  if (['acmesummit.example', 'acmeworkbooks.example'].includes(h)) return true;
  return ['steaksummit', 'workbookbarn', 'whiteservices', 'wsg-'].some((n) => h.includes(n));
}

export function canonicalSignPayload(timestamp, nonce, body) {
  return String(timestamp) + '.' + String(nonce) + '.' + String(body);
}

export function signatureHex(timestamp, nonce, body, secret) {
  return crypto.createHmac('sha256', String(secret)).update(canonicalSignPayload(timestamp, nonce, body), 'utf8').digest('hex');
}

export function verifyHmac(timestamp, nonce, body, secret, provided) {
  if (!secret || typeof provided !== 'string' || !provided) return false;
  const expected = signatureHex(timestamp, nonce, body, secret);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided.trim().toLowerCase(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function maxSkewSec() {
  const n = Number.parseInt(process.env.MG_INTAKE_MAX_SKEW_SEC || '300', 10);
  return Number.isFinite(n) && n >= 30 && n <= 3600 ? n : 300;
}

export function rateLimitCount() {
  const n = Number.parseInt(process.env.MG_INTAKE_RATE_LIMIT || '30', 10);
  return Number.isFinite(n) && n >= 1 && n <= 1000 ? n : 30;
}

// Hostname to secret. A value may be the secret string, or { secret, brand, site_key } bound to that host.
// A short secret is ignored. Parse failures return invalid and the raw text is dropped.
export function loadSecrets(raw = process.env.MG_INTAKE_SECRETS_JSON || '') {
  if (!String(raw).trim()) return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { invalid: true }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { invalid: true };
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    const host = normalizeSite(k);
    if (!host) continue;
    if (typeof v === 'string' && v.length >= 32) out[host] = { secret: v };
    else if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.secret === 'string' && v.secret.length >= 32) {
      out[host] = { secret: v.secret, brand: typeof v.brand === 'string' ? v.brand : '', site_key: typeof v.site_key === 'string' ? v.site_key : '' };
    }
  }
  return out;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function safeLog(log, msg, extra = {}) {
  const row = { msg: String(msg || '').slice(0, 80) };
  if (extra.site) row.site = String(extra.site).slice(0, 191);
  if (typeof extra.error === 'string' && /^[a-z0-9_]{1,40}$/.test(extra.error)) row.error = extra.error;
  if (typeof extra.created === 'boolean') row.created = extra.created;
  if (typeof extra.dry_run === 'boolean') row.dry_run = extra.dry_run;
  if (Array.isArray(extra.fields)) row.fields = extra.fields.filter((x) => typeof x === 'string' && /^[a-z0-9_]{1,40}$/.test(x));
  if (typeof log === 'function') log(row);
  return row;
}

export function publicError(err) {
  const code = err && (err.statusCode || err.status);
  if (code === 413 || err?.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || err?.message === 'body_too_large') {
    return { status: 422, body: { ok: false, error: 'invalid_json', fields: ['body'] } };
  }
  return { status: 500, body: { ok: false, error: 'server_error' } };
}

function header(headers, name) {
  if (!headers) return '';
  const v = headers[name.toLowerCase()] ?? headers[name];
  if (Array.isArray(v)) return v[0] == null ? '' : String(v[0]);
  return v == null ? '' : String(v);
}

function sameEntity(a, b) {
  const n = (s) => String(s || '').replace(/®/g, '').replace(/\s+/g, ' ').trim();
  return n(a) !== '' && n(a) === n(b);
}

export function shiftUtc(iso, { months = 0, years = 0 } = {}) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

function markerIn(value) {
  if (typeof value === 'string') return value.includes('[TEST-RELEASE-DESK]');
  if (Array.isArray(value)) return value.some(markerIn);
  if (value && typeof value === 'object') return Object.values(value).some(markerIn);
  return false;
}

export function dryRunOf(payload, headers) {
  if (header(headers, 'x-mg-dry-run') === '1') return true;
  if (payload && payload.meta && payload.meta.dry_run === true) return true;
  return markerIn(payload);
}

export function trapOf(meta) {
  if (!meta || meta.trap == null || meta.trap === false || meta.trap === '') return null;
  if (meta.trap === true) return '1';
  if (typeof meta.trap !== 'string' && typeof meta.trap !== 'number') return null;
  const s = String(meta.trap).replace(/[\r\n]/g, ' ').trim().slice(0, 40);
  return s || null;
}

export function attributionOf(payload) {
  const raw = payload ? payload.attribution : null;
  if (raw == null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'attribution' };
  const out = {};
  for (const key of ATTRIBUTION_KEYS) {
    if (raw[key] == null || raw[key] === '') continue;
    if (typeof raw[key] !== 'string' || raw[key].length > 512) return { error: 'attribution' };
    out[key] = raw[key];
  }
  return { value: Object.keys(out).length ? out : null };
}

function channelScopeOf(consent) {
  if (consent.channel_scope == null) {
    return consent.consent_basis === 'callback-only' ? ['call', 'email'] : ['call', 'text', 'email'];
  }
  const raw = consent.channel_scope;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 3 || raw.some((x) => !['call', 'text', 'email'].includes(x))) return null;
  return raw;
}

export function validatePayload(payload, siteMeta) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ['body_not_object'];
  if (payload.schema_version !== '1.0') errors.push('schema_version');
  if (typeof payload.idempotency_key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,79}$/.test(payload.idempotency_key)) errors.push('idempotency_key');
  if (!siteMeta) errors.push('site_unknown');
  else {
    if (normalizeSite(payload.site) !== siteMeta.host) errors.push('site_mismatch');
    if (payload.site_key !== siteMeta.site_key) errors.push('site_key');
    if (payload.brand !== siteMeta.brand) errors.push('brand');
    if (payload.vertical != null && payload.vertical !== '' && payload.vertical !== siteMeta.vertical) errors.push('vertical');
    if (payload.entity_named != null && payload.entity_named !== '' && !sameEntity(payload.entity_named, siteMeta.entity_named)) errors.push('entity_named');
    if (payload.consent && payload.consent.entity_named != null && payload.consent.entity_named !== '' && !sameEntity(payload.consent.entity_named, siteMeta.entity_named)) errors.push('entity_named');
  }
  if (!payload.submitted_at || typeof payload.submitted_at !== 'string' || Number.isNaN(new Date(payload.submitted_at).getTime())) errors.push('submitted_at');
  if (!payload.fields || typeof payload.fields !== 'object' || Array.isArray(payload.fields)) errors.push('fields');
  else {
    const email = payload.fields.email ? String(payload.fields.email).trim() : '';
    const phone = payload.fields.phone ? String(payload.fields.phone).trim() : '';
    if (!email && !phone) errors.push('email_or_phone');
    else if (email && !EMAIL.test(email.toLowerCase()) && !phone) errors.push('email_or_phone');
    if (phone && phone.length > 40) errors.push('phone');
    if (email && email.length > 254) errors.push('email');
  }
  if (!payload.form || typeof payload.form !== 'object' || Array.isArray(payload.form)) errors.push('form');
  else if (payload.form.ga4_form_id != null && payload.form.ga4_form_id !== '' && (typeof payload.form.ga4_form_id !== 'string' || payload.form.ga4_form_id.length > 80)) errors.push('ga4_form_id');
  if (!payload.consent || typeof payload.consent !== 'object' || Array.isArray(payload.consent)) errors.push('consent');
  else {
    const c = payload.consent;
    if (typeof c.sms_consent !== 'boolean') errors.push('sms_consent');
    if (!CONSENT_BASES.includes(c.consent_basis)) errors.push('consent_basis');
    else if (c.sms_consent === true && c.consent_basis === 'callback-only') errors.push('consent_basis');
    else if (c.sms_consent === false && c.consent_basis !== 'callback-only') errors.push('consent_basis');
    if (typeof c.consent_version !== 'string' || !c.consent_version.trim() || c.consent_version.length > 120) errors.push('consent_version');
    if (typeof c.consent_timestamp !== 'string' || Number.isNaN(new Date(c.consent_timestamp).getTime())) errors.push('consent_timestamp');
    if (typeof c.consent_url !== 'string' || c.consent_url.length > 500) errors.push('consent_url');
    if (typeof c.ip_hash !== 'string' || !HEX64.test(c.ip_hash)) errors.push('ip_hash');
    const text = c.text == null ? '' : String(c.text);
    if (text.length > 2000) errors.push('consent_text');
    if (c.sms_consent === true && !text.trim()) errors.push('consent_text');
    if (c.sms_consent === true && typeof c.consent_url === 'string' && !c.consent_url.trim()) errors.push('consent_url');
    if (c.channel_scope != null && channelScopeOf(c) == null) errors.push('channel_scope');
    if (c.user_agent_hash != null && c.user_agent_hash !== '' && (typeof c.user_agent_hash !== 'string' || !HEX64.test(c.user_agent_hash))) errors.push('user_agent_hash');
  }
  const ua = payload.meta && payload.meta.user_agent_hash;
  if (ua != null && ua !== '' && (typeof ua !== 'string' || !HEX64.test(ua))) errors.push('user_agent_hash');
  const attr = attributionOf(payload);
  if (attr.error) errors.push(attr.error);
  return [...new Set(errors)];
}

function channelNote(basis) {
  if (basis === 'callback-only') return 'reply to this inquiry only';
  if (basis === 'sms-request-only') return 'request-related texts only; no marketing';
  return '';
}

export function consentRecord(payload, siteMeta) {
  const c = payload.consent;
  const text = c.text == null ? '' : String(c.text);
  const stated = (c.recipient_tz || (payload.meta && payload.meta.recipient_tz) || '');
  const zone = recipientZone({ stated, phone: payload.fields && payload.fields.phone });
  const entity = siteMeta.entity_named;
  const plugin = payload.form && payload.form.plugin ? String(payload.form.plugin).slice(0, 40) : '';
  const formId = payload.form && payload.form.form_id != null ? String(payload.form.form_id).slice(0, 40) : '';
  const pagePath = payload.form && payload.form.page_path ? String(payload.form.page_path).slice(0, 80) : '';
  const ua = (c.user_agent_hash || (payload.meta && payload.meta.user_agent_hash) || '').toLowerCase();
  const scope = channelScopeOf(c);
  return {
    sms_consent: c.sms_consent ? 1 : 0,
    consent_basis: c.consent_basis,
    consent_version: String(c.consent_version).slice(0, 120),
    consent_text: text.trim() ? text : null,
    consent_timestamp: new Date(c.consent_timestamp),
    consent_url: String(c.consent_url || '').slice(0, 500),
    consent_source: `web form ${siteMeta.host} ${plugin} ${formId} ${pagePath}`.replace(/\s+/g, ' ').trim().slice(0, 240),
    entity_named: entity.slice(0, 191),
    channel_scope: JSON.stringify(scope),
    channel_note: channelNote(c.consent_basis),
    ip_hash: String(c.ip_hash).toLowerCase(),
    user_agent_hash: HEX64.test(ua) ? ua.toLowerCase() : null,
    form_id: formId,
    form_plugin: plugin,
    ga4_form_id: payload.form && payload.form.ga4_form_id ? String(payload.form.ga4_form_id).slice(0, 80) : null,
    inquiry_at: new Date(payload.submitted_at),
    ebr_inquiry_expires_on: shiftUtc(payload.submitted_at, { months: INQUIRY_MONTHS }),
    consent_retain_until: shiftUtc(payload.submitted_at, { years: CONSENT_RETAIN_YEARS }),
    internal_dnc_status: 'unchecked',
    recipient_tz: zone.tz,
    recipient_tz_source: zone.source,
    exception_covers: `${entity} only`.slice(0, 191),
    attribution: attributionOf(payload).value,
    trap: trapOf(payload.meta),
    brand_route: null,
  };
}

function cleanEmail(v) {
  return classifyEmail(v).email || '';
}

function digitsOf(v) {
  return String(v || '').replace(/\D/g, '');
}

async function rememberNonce(site, nonce, hash, nowMs) {
  const exp = new Date(nowMs + (maxSkewSec() + 60) * 1000);
  await q('DELETE FROM public_intake_nonces WHERE expires_at <= CURRENT_TIMESTAMP(3) LIMIT 100');
  const prev = await one('SELECT body_hash, expires_at FROM public_intake_nonces WHERE site=? AND nonce=?', [site, nonce]);
  if (prev && new Date(prev.expires_at).getTime() > nowMs) return prev.body_hash === hash;
  if (prev) await q('DELETE FROM public_intake_nonces WHERE site=? AND nonce=?', [site, nonce]);
  try {
    await q('INSERT INTO public_intake_nonces (site, nonce, body_hash, expires_at) VALUES (?,?,?,?)', [site, nonce, hash, exp]);
    return true;
  } catch (e) {
    if (e.code !== 'ER_DUP_ENTRY' && e.errno !== 1062) throw e;
    const again = await one('SELECT body_hash FROM public_intake_nonces WHERE site=? AND nonce=?', [site, nonce]);
    return !!(again && again.body_hash === hash);
  }
}

async function projectFor(db, host) {
  const raw = process.env.MG_INTAKE_PROJECT_MAP || '';
  if (String(raw).trim()) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const id = Number(parsed[host]);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const row = await db.get('SELECT id, workspace_id FROM projects WHERE id=? AND workspace_id > 0', [id]);
    return row ? { projectId: Number(row.id), workspaceId: Number(row.workspace_id) } : null;
  }
  const rows = await db.all('SELECT p.id, p.workspace_id, p.domain, w.plan FROM projects p JOIN workspaces w ON w.id=p.workspace_id');
  const hits = rows.filter((r) => normalizeSite(r.domain) === host);
  if (hits.length === 1) return { projectId: Number(hits[0].id), workspaceId: Number(hits[0].workspace_id) };
  const internal = hits.filter((r) => r.plan === 'internal');
  if (internal.length === 1) return { projectId: Number(internal[0].id), workspaceId: Number(internal[0].workspace_id) };
  return null;
}

async function matchContact(db, scope, email, phone) {
  if (email) {
    const c = await db.get('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE', [scope.workspaceId, scope.projectId, email]);
    if (c) return c;
  }
  const d = digitsOf(phone);
  if (d.length >= 7) {
    const rows = await db.all('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND phone LIKE ? ORDER BY id LIMIT 50', [scope.workspaceId, scope.projectId, `%${d.slice(-4)}`]);
    return rows.find((c) => digitsOf(c.phone).slice(-10) === d.slice(-10)) || null;
  }
  return null;
}

function leadIdOf(key) {
  return 'DRY-' + String(key).replace(/-/g, '').slice(0, 12);
}

async function writeLead(db, payload, hash, siteMeta, { dry, project }) {
  const key = payload.idempotency_key;
  const workspaceId = project ? project.workspaceId : 0;
  const prior = await db.get('SELECT public_lead_id, body_hash, dry_run FROM public_intake_leads WHERE idempotency_key=? AND site=? AND workspace_id=? FOR UPDATE', [key, siteMeta.host, workspaceId]);
  if (prior) {
    if (prior.body_hash !== hash) {
      const err = new Error('idempotency_conflict');
      err.code = 'conflict';
      throw err;
    }
    return { lead_id: prior.public_lead_id, created: false, dry_run: !!Number(prior.dry_run) };
  }
  if (dry) {
    const leadId = leadIdOf(key);
    await db.run('INSERT INTO public_intake_leads (workspace_id, idempotency_key, body_hash, public_lead_id, site, site_key, brand, dry_run, trap) VALUES (0,?,?,?,?,?,?,1,?)', [key, hash, leadId, siteMeta.host, siteMeta.site_key, siteMeta.brand, trapOf(payload.meta)]);
    return { lead_id: leadId, created: false, dry_run: true };
  }
  if (!project) {
    const err = new Error('site_unmapped');
    err.code = 'unmapped';
    throw err;
  }
  const scopeFull = { workspaceId: project.workspaceId, projectId: project.projectId, userId: null };
  const classified = classifyEmail(payload.fields.email);
  const email = classified.email || '';
  const phoneRaw = payload.fields.phone ? String(payload.fields.phone).trim().slice(0, 40) : '';
  const phone = toE164(phoneRaw) || phoneRaw;
  const name = payload.fields.name ? String(payload.fields.name).trim().slice(0, 160) : '';
  let contact = await matchContact(db, scopeFull, email, phone);
  if (!contact) {
    contact = await createContact(db, scopeFull, { name: name || 'Website lead', email: email || null, phone, source: 'form' });
  } else {
    if (!contact.email && email) await db.run('UPDATE crm_contacts SET email=? WHERE id=? AND workspace_id=? AND project_id=? AND (email IS NULL OR email="")', [email, contact.id, scopeFull.workspaceId, scopeFull.projectId]);
    if (!contact.phone && phone) await db.run('UPDATE crm_contacts SET phone=? WHERE id=? AND workspace_id=? AND project_id=? AND (phone IS NULL OR phone="")', [phone, contact.id, scopeFull.workspaceId, scopeFull.projectId]);
  }
  if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, scopeFull, contact.id, classified, payload.fields.email);
  const record = consentRecord(payload, siteMeta);
  if (record.recipient_tz) {
    await db.run('UPDATE crm_contacts SET timezone=? WHERE id=? AND workspace_id=? AND project_id=? AND (timezone IS NULL OR timezone="")', [record.recipient_tz, contact.id, scopeFull.workspaceId, scopeFull.projectId]);
  }
  await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scopeFull.workspaceId, contact.id, 'web-form']);
  await db.run('INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [scopeFull.workspaceId, scopeFull.projectId, 'Website form']);
  const pipe = await journeyPipelineIn(db, scopeFull);
  const stage = await db.get("SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND journey_step='new_lead' ORDER BY position, id LIMIT 1", [scopeFull.workspaceId, pipe.id]);
  if (!stage) {
    const err = new Error('no_new_lead');
    err.code = 'unmapped';
    throw err;
  }
  const plugin = record.form_plugin || 'form';
  const deal = await createOpportunity(db, scopeFull, { contact_id: contact.id, stage_id: stage.id, title: `Web form ${plugin}`.slice(0, 160), amount_cents: 0 });
  const message = payload.fields.message ? String(payload.fields.message).slice(0, 4000) : '';
  if (message.trim()) await insertNote(db, scopeFull, contact.id, message, { note_type: 'general', contactName: contact.name });
  if (record.sms_consent === 1 && record.consent_basis === 'pewc_checkbox' && phone) {
    const existing = await db.get('SELECT status, suppressed FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=? FOR UPDATE', [contact.id, 'sms', scopeFull.workspaceId]);
    const blocked = existing && (existing.status === 'revoked' || Number(existing.suppressed) === 1 || existing.status === 'granted');
    if (!blocked) {
      const source = `Website form ${siteMeta.host} ${record.consent_version}`.slice(0, 120);
      if (!existing) {
        await db.run('INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source, updated_by) VALUES (?,?,?,?,?,?,0,?,NULL)', [contact.id, 'sms', scopeFull.workspaceId, scopeFull.projectId, phone.slice(0, 254), 'granted', source]);
      } else {
        await db.run('UPDATE crm_consent SET status=?, suppressed=0, source=?, address=? WHERE contact_id=? AND channel=? AND workspace_id=? AND status=?', ['granted', source, phone.slice(0, 254), contact.id, 'sms', scopeFull.workspaceId, 'unknown']);
      }
      await db.run('INSERT INTO crm_contact_consents (workspace_id, contact_id, channel, state, source, author_id) VALUES (?,?,?,?,?,NULL)', [scopeFull.workspaceId, contact.id, 'sms', 'opted_in', 'form']);
    }
  }
  const leadId = String(deal.id);
  await db.run(`INSERT INTO public_intake_leads (
      workspace_id, project_id, idempotency_key, body_hash, public_lead_id, site, site_key, brand, vertical,
      contact_id, opportunity_id, dry_run, sms_consent, consent_basis, consent_version, consent_text, consent_timestamp,
      consent_url, consent_source, entity_named, channel_scope, channel_note, ip_hash, user_agent_hash, form_id, form_plugin,
      ga4_form_id, inquiry_at, ebr_inquiry_expires_on, consent_retain_until, internal_dnc_status, recipient_tz, recipient_tz_source,
      exception_covers, attribution, trap, brand_route)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`, [
    scopeFull.workspaceId, scopeFull.projectId, key, hash, leadId, siteMeta.host, siteMeta.site_key, siteMeta.brand, siteMeta.vertical,
    contact.id, deal.id, record.sms_consent, record.consent_basis, record.consent_version, record.consent_text, record.consent_timestamp,
    record.consent_url, record.consent_source, record.entity_named, record.channel_scope, record.channel_note, record.ip_hash, record.user_agent_hash,
    record.form_id, record.form_plugin, record.ga4_form_id, record.inquiry_at, record.ebr_inquiry_expires_on, record.consent_retain_until,
    record.internal_dnc_status, record.recipient_tz, record.recipient_tz_source, record.exception_covers,
    record.attribution ? JSON.stringify(record.attribution) : null, record.trap,
  ]);
  return { lead_id: leadId, created: true, dry_run: false, scope: scopeFull };
}

function accepted(row, created) {
  return { status: 202, body: { ok: true, lead_id: row.lead_id, created, dry_run: !!row.dry_run } };
}

export async function receive(rawBody, headers, { log = () => {}, nowMs = Date.now() } = {}) {
  const siteHeader = normalizeSite(header(headers, 'x-mg-site'));
  const timestamp = header(headers, 'x-mg-timestamp');
  const nonce = header(headers, 'x-mg-nonce');
  const sig = header(headers, 'x-mg-signature');
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const body = raw.toString('utf8');
  if (!siteHeader || !timestamp || !nonce || !sig || body === '') {
    safeLog(log, 'missing_auth_or_body', { site: siteHeader || 'none', error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  if (raw.length > MAX_BODY_BYTES) return { status: 422, body: { ok: false, error: 'invalid_json', fields: ['body'] } };
  if (excludedHost(siteHeader)) {
    safeLog(log, 'excluded_site', { site: siteHeader, error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  if (!/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{16,64}$/i.test(nonce)) {
    safeLog(log, 'bad_auth', { site: siteHeader, error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  const ts = Number.parseInt(timestamp, 10);
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > maxSkewSec()) {
    safeLog(log, 'skew', { site: siteHeader, error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  const secrets = loadSecrets();
  if (secrets.invalid) {
    safeLog(log, 'secrets_json_invalid', { error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  const secretRow = secrets[siteHeader];
  const siteMeta = siteFor(siteHeader);
  if (!secretRow || !siteMeta) {
    safeLog(log, 'unknown_site', { site: siteHeader, error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  if ((secretRow.brand && secretRow.brand !== siteMeta.brand) || (secretRow.site_key && secretRow.site_key !== siteMeta.site_key)) {
    safeLog(log, 'secret_binding', { site: siteHeader, error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  if (!verifyHmac(timestamp, nonce, body, secretRow.secret, sig)) {
    safeLog(log, 'bad_hmac', { site: siteHeader, error: 'unauthorized' });
    return { status: 401, body: { ok: false, error: 'unauthorized' } };
  }
  if (process.env.NODE_ENV === 'test' && header(headers, 'x-mg-test-fault') === '1') {
    throw new Error('intake_fault');
  }
  const hash = sha256Hex(raw);
  if (!await rememberNonce(siteHeader, nonce.toLowerCase(), hash, nowMs)) {
    safeLog(log, 'nonce_replay', { site: siteHeader, error: 'nonce_replay' });
    return { status: 409, body: { ok: false, error: 'nonce_replay' } };
  }
  let payload;
  try { payload = JSON.parse(body); } catch { return { status: 422, body: { ok: false, error: 'invalid_json', fields: ['body'] } }; }
  const errors = validatePayload(payload, siteMeta);
  if (errors.length) {
    safeLog(log, 'validation_failed', { site: siteHeader, error: 'validation_failed', fields: errors });
    return { status: 422, body: { ok: false, error: 'validation_failed', fields: errors } };
  }
  const dry = dryRunOf(payload, headers);
  const project = dry ? null : await projectFor({ get: one, all: q }, siteHeader);
  if (!dry && !project) {
    safeLog(log, 'site_unmapped', { site: siteHeader, error: 'site_unmapped' });
    return { status: 422, body: { ok: false, error: 'validation_failed', fields: ['site_unmapped'] } };
  }
  const workspaceId = project ? project.workspaceId : 0;
  const prior = await one('SELECT public_lead_id, body_hash, dry_run FROM public_intake_leads WHERE idempotency_key=? AND site=? AND workspace_id=?', [payload.idempotency_key, siteHeader, workspaceId]);
  if (prior) {
    if (prior.body_hash !== hash) {
      safeLog(log, 'idempotency_conflict', { site: siteHeader, error: 'idempotency_conflict' });
      return { status: 409, body: { ok: false, error: 'idempotency_conflict' } };
    }
    safeLog(log, 'idempotent_replay', { site: siteHeader, created: false, dry_run: !!Number(prior.dry_run) });
    return accepted({ lead_id: prior.public_lead_id, dry_run: !!Number(prior.dry_run) }, false);
  }
  const ipHash = String(payload.consent.ip_hash).toLowerCase();
  let allowed = false;
  try { allowed = await consumeRateLimit(`mg-intake:${siteHeader}:${ipHash}`, { limit: rateLimitCount(), seconds: 60 }); }
  catch { allowed = false; }
  if (!allowed) {
    safeLog(log, 'rate_limited', { site: siteHeader, error: 'rate_limited' });
    return { status: 429, body: { ok: false, error: 'rate_limited' } };
  }
  try {
    const result = await tx((db) => writeLead(db, payload, hash, siteMeta, { dry, project }));
    safeLog(log, dry ? 'dry_run_accepted' : 'accepted', { site: siteHeader, created: result.created, dry_run: result.dry_run });
    return accepted(result, result.created);
  } catch (e) {
    if (e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062 || e.code === 'conflict')) {
      const again = await one('SELECT public_lead_id, body_hash, dry_run FROM public_intake_leads WHERE idempotency_key=? AND site=? AND workspace_id=?', [payload.idempotency_key, siteHeader, workspaceId]);
      if (again && again.body_hash === hash) return accepted({ lead_id: again.public_lead_id, dry_run: !!Number(again.dry_run) }, false);
      safeLog(log, 'idempotency_conflict', { site: siteHeader, error: 'idempotency_conflict' });
      return { status: 409, body: { ok: false, error: 'idempotency_conflict' } };
    }
    if (e && e.code === 'unmapped') {
      safeLog(log, 'site_unmapped', { site: siteHeader, error: 'site_unmapped' });
      return { status: 422, body: { ok: false, error: 'validation_failed', fields: ['site_unmapped'] } };
    }
    if (e instanceof CrmError) {
      safeLog(log, 'adapter_error', { site: siteHeader, error: 'adapter_error' });
      return { status: 422, body: { ok: false, error: 'adapter_error' } };
    }
    throw e;
  }
}
