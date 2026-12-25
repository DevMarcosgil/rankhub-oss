// src/crm/merge-w15.js — W1.5 merge fields (D-A1-124): loads what the tokens of one text can need (the contact, its company, the owner, the
// account, the appointment, the first and latest attribution). The token list, the fallback syntax, the sealing of record values and the
// filling itself are in src/crm/merge-tokens.js (pure).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { outboundLocale } from '../i18n.js';
import { rightNow, appointmentVars, rawPhone, words, fmt, LEGACY_CONTACT, MERGE_KEYS } from './merge-tokens.js';

// Loads what the tokens of one text can need, once. opts: cache (shared across contacts of one send), appointmentId, userId (overrides the owner).
export async function loadMergeContext(scope, contactId, opts = {}) {
  const cache = opts.cache || {};
  const W = scope.workspaceId; const P = scope.projectId;
  cache.cv ||= Object.fromEntries((await q('SELECT value_key, value_text FROM crm_custom_values WHERE workspace_id=? AND project_id=?', [W, P])).map(r => [r.value_key, r.value_text]));
  if (!cache.tz) { const w = await one('SELECT timezone, outbound_language FROM workspaces WHERE id=?', [W]); cache.tz = w?.timezone || 'America/New_York'; cache.locale = outboundLocale(w?.outbound_language); cache.outLang = w?.outbound_language || 'en'; } // W1.7 D-A1-101
  // Batch R2 D-A1-101: a custom value with a text in the workspace's outbound language prints that text instead of the
  // base value (CRM_CUSTOM_VALUE_LANGS). English (the base) and missing rows keep the base value.
  if (config.crm?.customValueLangs && cache.outLang && cache.outLang !== 'en') {
    cache.cvLang ||= (async () => { const rows = await q('SELECT value_key, value_text FROM crm_custom_value_texts WHERE workspace_id=? AND project_id=? AND lang=?', [W, P, cache.outLang]); const over = {}; for (const r of rows) over[r.value_key] = r.value_text; return over; })();
    Object.assign(cache.cv, await cache.cvLang);
  }
  const out = { custom: cache.cv, contact: {}, company: {}, user: {}, location: null, appointment: {}, calendar: {}, labels: {}, job: {}, tz: cache.tz, locale: cache.locale || 'en-US', found: !contactId };
  // D-A1-036 (Batch R2): {{labels.contact}} and friends — the workspace's renamed object words in outbound text.
  if (config.crm?.labelsEverywhere) {
    const { getLabels } = await import('./panel-w14.js');
    const L = await getLabels(scope);
    out.labels = { contact: L.contacts.singular, contacts: L.contacts.plural, company: L.companies.singular, companies: L.companies.plural, opportunity: L.opportunities.singular, opportunities: L.opportunities.plural };
  }
  let c = null;
  if (contactId) {
    c = await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [contactId, W, P]);
    if (c) {
      out.found = true;
      const extra = {};
      for (const r of await q("SELECT f.field_key, f.field_type, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id WHERE v.workspace_id=? AND v.project_id=? AND f.object_type='contact' AND v.record_id=?", [W, P, c.id])) {
        let v = r.value_text; // what a message should print for the newer types: plain text, a file's name, a member's name
        if (r.field_type === 'richtext') v = String(v).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
        else if (r.field_type === 'file' || r.field_type === 'signature') v = String(v).split('|').slice(1).join('|');
        else if (r.field_type === 'datetime') v = String(v).replace('T', ' ');
        else if (r.field_type === 'user') { cache.users ||= new Map(); if (!cache.users.has(v)) cache.users.set(v, (await one('SELECT name, email FROM users WHERE id=? AND workspace_id=?', [Number(v), W])) || null); const u = cache.users.get(v); v = u ? (u.name || u.email) : ''; }
        extra[r.field_key] = v;
      }
      const co = c.company_id ? await one('SELECT name, domain, phone, address FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [c.company_id, W, P]) : null; // W1.3 D-A1-035: this project only
      if (co) out.company = { name: co.name, domain: co.domain, phone: co.phone, address: co.address };
      const w = words(c.name); const cityLine = [c.city, [c.state, c.postal].map(s => String(s || '').trim()).filter(Boolean).join(' ')].map(s => String(s || '').trim()).filter(Boolean).join(', ');
      const addr = [c.address_line1, c.address_line2, cityLine].map(s => String(s || '').trim()).filter(Boolean).join(', '); // 1 Main St, Richmond, KY 40475
      const dob = c.birthday ? (c.birthday instanceof Date ? c.birthday.toISOString().slice(0, 10) : String(c.birthday).slice(0, 10)) : '';
      const builtin = {
        name: c.name, first_name: w[0] || '', last_name: w.length > 1 ? w[w.length - 1] : '', email: c.email || '', phone: c.phone || '', phone_raw: rawPhone(c.phone), company: c.company || '', company_name: co?.name || c.company || '',
        full_address: addr, address1: c.address_line1 || '', address2: c.address_line2 || '', city: c.city || '', state: c.state || '', postal_code: c.postal || '', country: c.country || '', timezone: c.timezone || '',
        date_of_birth: dob ? fmt(Date.parse(`${dob}T12:00:00Z`), 'UTC', { month: 'short', day: 'numeric', year: 'numeric' }) : '', source: c.source || '', id: String(c.id),
      };
      const legacy = Object.fromEntries(Object.entries(builtin).filter(([k]) => LEGACY_CONTACT.has(k)));
      out.contact = { ...builtin, ...extra, ...legacy };
      // Closeout 3c #75: {{job.*}} — this contact's most recently completed (else latest) field job in the project,
      // so a review ask names the actual work. Blank when the contact has no job here.
      const job = await one('SELECT job_code, description, status FROM field_jobs WHERE contact_id=? AND workspace_id=? AND project_id=? ORDER BY (date_completed IS NULL), date_completed DESC, id DESC LIMIT 1', [c.id, W, P]).catch(() => null);
      if (job) out.job = { description: String(job.description || '').trim(), code: job.job_code || '', status: job.status || '' };
      // First and latest attribution: the visitor's UTM details on the contact's form and survey submissions (this project only).
      const subs = await q('SELECT utm_source, utm_medium, utm_campaign, referrer_host FROM crm_submissions WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY id', [W, P, c.id]).catch(() => []);
      const one3 = (s) => (s ? { sessionSource: s.referrer_host ? 'Referral' : s.utm_medium ? 'Paid' : 'Direct', url: '', campaign: s.utm_campaign || '', utmSource: s.utm_source || '', utmMedium: s.utm_medium || '', referrer: s.referrer_host || '' } : null);
      const first = one3(subs[0]); const last = one3(subs[subs.length - 1]);
      for (const [pre, src] of [['attributionSource', first], ['lastAttributionSource', last]]) if (src) for (const [k, v] of Object.entries(src)) out.contact[`${pre}.${k}`] = v;
    }
  }
  // D-A4-118 (Batch P, flag CRM_MEMBER_LOGIN_TOKEN): {{member.login_link}} mints a FRESH member sign-in link (makeLink
  // rules: the portal's link life, hashed at rest) - only when the text being built actually uses the token, and blank
  // for a contact who is not an active member. {{member.name}} / {{member.email}} come from the member row.
  out.member = {};
  if (c && config.crm.memberLoginToken) {
    const m = await one('SELECT id, display_name, email, status FROM mem_members WHERE contact_id=? AND workspace_id=? AND project_id=?', [c.id, W, P]);
    if (m) {
      out.member = { name: m.display_name || '', email: m.email || '' };
      if (m.status === 'active' && /\{\{\s*member\.login_link/.test(String(opts.template || ''))) {
        const { makeLink } = await import('../memberships/members.js');
        const { portalBase } = await import('../memberships/welcome.js');
        const link = await makeLink(scope, { member_id: m.id });
        out.member.login_link = `${await portalBase({ get: (sql, a) => one(sql, a) }, scope)}${link.path}`;
      }
    }
  }
  const userId = opts.userId ?? c?.owner_id ?? scope.userId ?? null;
  if (userId != null) { cache.users ||= new Map(); if (!cache.users.has(String(userId))) cache.users.set(String(userId), (await one('SELECT name, email FROM users WHERE id=? AND workspace_id=?', [userId, W])) || null); const u = cache.users.get(String(userId)); if (u) { const w = words(u.name); out.user = { name: u.name || '', first_name: w[0] || '', last_name: w.length > 1 ? w[w.length - 1] : '', email: u.email || '' }; } }
  if (!cache.loc) {
    const p = await one('SELECT id, name, domain FROM projects WHERE id=? AND workspace_id=?', [P, W]);
    const s = await one('SELECT business_name, business_address, business_phone, business_email FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [P, W]).catch(() => null);
    cache.loc = p ? { name: s?.business_name || p.name || '', full_address: s?.business_address || '', address: s?.business_address || '', email: s?.business_email || '', phone: s?.business_phone || '', phone_raw: rawPhone(s?.business_phone), website: String(p.domain || '').replace(/^https?:\/\//i, ''), id: String(p.id) } : {};
  }
  out.location = cache.loc;
  if (opts.appointmentId) {
    const a = await one('SELECT * FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [opts.appointmentId, W, P]);
    if (a) {
      const cal = await one('SELECT id, name, token, booking_secret, timezone, meeting_url FROM crm_calendars WHERE id=? AND workspace_id=?', [a.calendar_id, W]).catch(() => null);
      const links = {};
      if (cal?.token && cal?.booking_secret) { const { manageLinkPath } = await import('./calendar.js'); links.manage = `${config.appUrl}${manageLinkPath(cal, a)}`; }
      const stamp = (ms) => new Date(Number(ms)).toISOString().replace(/[-:]|\.\d{3}/g, '');
      links.google = `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: 'TEMPLATE', text: a.title || cal?.name || 'Appointment', dates: `${stamp(a.start_ms)}/${stamp(a.end_ms)}`, details: '' })}`;
      out.appointment = appointmentVars(a, cal, out.tz, out.user, links, out.locale); out.calendar = { name: cal?.name || '' };
    }
  }
  if (opts.jobFields) out.job = opts.jobFields;
  return out;
}

// The list a person picks tokens from (Custom Fields > Merge fields): every namespace with its keys, plus this project's own custom fields and values.
export async function mergeList(scope) {
  const cf = await q("SELECT field_key, label FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='contact' AND archived_at IS NULL ORDER BY position, id", [scope.workspaceId, scope.projectId]);
  const cv = await q('SELECT value_key, label FROM crm_custom_values WHERE workspace_id=? AND project_id=? ORDER BY value_key', [scope.workspaceId, scope.projectId]);
  const T = (ns, keys) => keys.map((k) => ({ token: `{{${ns}.${k}}}`, name: k }));
  return [
    { group: 'Contact', note: 'From the contact the message is for.', items: T('contact', MERGE_KEYS.contact.filter((k) => !k.includes('Source'))) },
    { group: 'Contact: how they found you', note: 'From the form or survey they used: the first visit and the latest one.', items: T('contact', MERGE_KEYS.contact.filter((k) => k.includes('Source'))) },
    { group: 'Your contact fields', note: 'The custom fields of this project.', items: cf.map((f) => ({ token: `{{contact.${f.field_key}}}`, name: f.label })) },
    { group: 'Custom values', note: 'Text you keep once and use everywhere.', items: cv.map((v) => ({ token: `{{custom.${v.value_key}}}`, name: v.label })) },
    { group: 'Company', note: 'The company record of the contact.', items: T('company', MERGE_KEYS.company) },
    { group: 'User', note: 'The owner of the contact, else the person sending.', items: T('user', MERGE_KEYS.user) },
    { group: 'Account', note: 'Your business, from Payments settings and the project.', items: T('location', MERGE_KEYS.location) },
    { group: 'Date and time now', note: 'In the workspace time zone.', items: T('right_now', MERGE_KEYS.right_now) },
    { group: 'Appointment', note: 'Filled in a workflow that started from an appointment; blank elsewhere.', items: [...T('appointment', MERGE_KEYS.appointment), ...T('calendar', MERGE_KEYS.calendar)] },
    { group: 'Job', note: 'The contact\'s latest job in this project: what was done, its job code and where it stands.', items: T('job', MERGE_KEYS.job) },
    // D-A4-118 (Batch P): the member group is listed only with CRM_MEMBER_LOGIN_TOKEN on.
    ...(config.crm.memberLoginToken ? [{ group: 'Member portal', note: 'The contact as a portal member. The sign-in link is made fresh each time a message is built; blank when the contact is not a member.', items: T('member', MERGE_KEYS.member) }] : []),
  ];
}
