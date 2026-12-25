// src/crm/contact-rules.js — lane F (2026-10-30): pure rules for the contact profile. No database, no clock.
// Contact types, the checks that stop a type change, the label or role, a second email and phone with extensions,
// per-channel consent records, the profile flags, jobs grouped by state, safe note text with @mentions and a length cap,
// lifetime value, the list filter and columns, and the Excel export. contact-profile.js reads and writes the rows.

// ---------- types ----------
export const SYSTEM_TYPES = ['Customer', 'Insurance', 'Supplier', 'Vendor', 'Crew lead'];
export const DEFAULT_TYPE = 'Customer';
export const TYPE_MAX = 40;
export const ROLE_MAX = 80;

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// A custom type name. System names cannot be reused (case-insensitive), so the locked list stays unique.
export function customTypeName(name, existing = []) {
  const n = clean(name, TYPE_MAX);
  if (!n) return { error: 'Type name is required' };
  const all = [...SYSTEM_TYPES, ...existing].map(x => x.toLowerCase());
  if (all.includes(n.toLowerCase())) return { error: 'That type already exists' };
  return { name: n };
}
export const isSystemType = name => SYSTEM_TYPES.some(t => t.toLowerCase() === String(name || '').toLowerCase());
export function resolveType(name, customs = []) {
  const n = clean(name, TYPE_MAX);
  if (!n) return { type: DEFAULT_TYPE };
  const hit = [...SYSTEM_TYPES, ...customs].find(t => t.toLowerCase() === n.toLowerCase());
  return hit ? { type: hit } : { error: `Unknown contact type: ${n}` };
}

// Why a contact may not change type. facts: { is_primary_on_job, has_invoices, is_cosigner, quickbooks_linked, is_supplier_record, is_crew_record }.
export function typeChangeBlockers(from, to, facts = {}) {
  if (!from || String(from).toLowerCase() === String(to).toLowerCase()) return [];
  const out = [];
  if (facts.is_supplier_record) out.push('This contact is a supplier on an order, so its type is fixed.');
  if (facts.is_crew_record) out.push('This contact is a crew lead on the crew list, so its type is fixed.');
  if (facts.is_primary_on_job && String(from).toLowerCase() === 'customer') out.push('This customer is the primary contact on a job.');
  if (facts.has_invoices && String(from).toLowerCase() === 'customer') out.push('This customer has invoices.');
  if (facts.quickbooks_linked) out.push('This contact is linked to QuickBooks.');
  if (facts.is_cosigner) out.push('This contact co-signs a proposal.');
  return out;
}

// ---------- second email and phone ----------
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const digits = (v, max) => String(v ?? '').replace(/[^\d]/g, '').slice(0, max);

// Returns { value } or { error }. Crew leads need an email (a crew lead without one cannot be reached for a work order).
export function validateProfile(input, { email, customs = [] } = {}) {
  const t = resolveType(input.contact_type, customs);
  if (t.error) return { error: t.error };
  const role = clean(input.label_role, ROLE_MAX);
  const email2 = clean(input.email2, 254).toLowerCase();
  if (email2 && !EMAIL.test(email2)) return { error: 'Second email is not a valid address' };
  const primary = clean(email, 254);
  if (t.type === 'Crew lead' && !primary && !email2) return { error: 'A crew lead needs an email address' };
  return { value: {
    contact_type: t.type, label_role: role, email2: email2 || null,
    phone_ext: digits(input.phone_ext, 8), phone2: clean(input.phone2, 40), phone2_ext: digits(input.phone2_ext, 8),
  } };
}
export const phoneWithExt = (phone, ext) => (phone ? (ext ? `${phone} ext. ${ext}` : phone) : '');

// ---------- consent: one append-only row per change, newest wins ----------
export const CONSENT_CHANNELS = ['email', 'email2', 'sms', 'sms2'];
export const CONSENT_STATES = ['opted_in', 'opted_out'];
export const CONSENT_SOURCES = ['staff', 'customer_request', 'form', 'import', 'reply_stop'];
export function consentEntry({ channel, state, source, author }) {
  if (!CONSENT_CHANNELS.includes(channel)) return { error: 'Unknown channel' };
  if (!CONSENT_STATES.includes(state)) return { error: 'State must be opted_in or opted_out' };
  if (!CONSENT_SOURCES.includes(source)) return { error: 'Unknown source' };
  if (!author) return { error: 'The person recording consent is required' };
  return { value: { channel, state, source, author } };
}
// rows: [{ channel, state, source, author_name, created_at, id }] -> latest per channel; a channel never recorded is "not recorded".
export function latestConsents(rows) {
  const out = Object.fromEntries(CONSENT_CHANNELS.map(c => [c, { state: 'not_recorded' }]));
  for (const r of [...rows].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || Number(a.id || 0) - Number(b.id || 0))) {
    if (out[r.channel]) out[r.channel] = { state: r.state, source: r.source, author: r.author_name || null, at: r.created_at };
  }
  return out;
}
// A message to a channel is allowed unless the newest record is an opt-out.
export const mayContact = (consents, channel) => consents?.[channel]?.state !== 'opted_out';

// ---------- profile flags ----------
export function profileFlags({ jobs = [], invoices = 0, primaryJobIds = [], cosigns = 0, quickbooks = false } = {}) {
  return { has_jobs: jobs.length > 0, has_invoices: Number(invoices) > 0, is_primary_contact: primaryJobIds.length > 0, is_proposal_cosigner: Number(cosigns) > 0, is_quickbooks_linked: !!quickbooks };
}

// ---------- jobs grouped on the profile ----------
export const JOB_GROUPS = ['Active', 'Completed', 'Lost', 'Other'];
const ACTIVE = ['Needs Bid', 'Bid Submitted', 'Sold', 'Scheduled', 'In Progress'];
const DONE = ['Completed', 'Invoiced', 'Paid'];
export function jobGroup(status) { return ACTIVE.includes(status) ? 'Active' : DONE.includes(status) ? 'Completed' : status === 'Canceled' ? 'Lost' : 'Other'; }
// counts: { [jobId]: { tasks, reports, proposals } } shown on each card.
export function groupJobs(jobs, counts = {}) {
  const groups = JOB_GROUPS.map(name => ({ name, jobs: [] }));
  for (const j of jobs) groups.find(g => g.name === jobGroup(j.status)).jobs.push({ ...j, summary: { tasks: 0, reports: 0, proposals: 0, ...(counts[j.id] || {}) } });
  return groups;
}

// ---------- notes: bold, italic, underline and links only; capped at 5000 characters of text ----------
export const NOTE_MAX = 5000;
const un = s => s.replace(/&(amp|lt|gt);/g, (_, k) => ({ amp: '&', lt: '<', gt: '>' })[k]);
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Input is the editor's small markup: <b>, <i>, <u>, <a href>. Anything else is shown as plain text. Returns { html, text, length }.
export function noteHtml(input) {
  const raw = String(input ?? '');
  const text = raw.replace(/<\/?(b|i|u|strong|em)>/gi, '').replace(/<a\s+href="[^"]*">/gi, '').replace(/<\/a>/gi, '');
  const plain = un(text);
  if (plain.length > NOTE_MAX) return { error: `A note holds up to ${NOTE_MAX} characters`, length: plain.length };
  let out = ''; let i = 0; const open = [];
  const tag = /<(\/?)(b|i|u|strong|em|a)(\s+href="(https?:\/\/[^"\s<>]*)")?\s*>/gi;
  for (let m; (m = tag.exec(raw));) {
    out += esc(un(raw.slice(i, m.index)));
    i = tag.lastIndex;
    const name = m[2].toLowerCase().replace('strong', 'b').replace('em', 'i');
    if (m[1]) { const k = open.lastIndexOf(name); if (k >= 0) { out += open.splice(k).reverse().map(n => `</${n}>`).join(''); } continue; }
    if (name === 'a') { if (!m[4]) continue; out += `<a href="${esc(m[4])}" rel="noopener noreferrer" target="_blank">`; open.push('a'); } else { out += `<${name}>`; open.push(name); }
  }
  out += esc(un(raw.slice(i)));
  out += open.reverse().map(n => `</${n}>`).join('');
  return { html: out, text: plain, length: plain.length };
}
// @First Last mentions against the team list: returns the user ids named.
export function mentionedUsers(text, team) {
  const t = String(text || '').toLowerCase(); const ids = [];
  for (const u of team) if (u.name && t.includes(`@${u.name.toLowerCase()}`)) ids.push(u.id);
  return ids;
}

// ---------- lifetime value ----------
// payments: [{ paid_cents }] (the receivables of this contact's jobs). Null when there is nothing to add up, never 0.
export function lifetimeValue(payments) {
  const rows = (payments || []).filter(p => p.paid_cents != null);
  return rows.length ? { cents: rows.reduce((a, p) => a + Number(p.paid_cents || 0), 0), jobs: rows.length } : { cents: null, jobs: 0 };
}

// ---------- list: type filter, search, latest job, columns ----------
export const LIST_COLUMNS = [['first_name', 'First name'], ['last_name', 'Last name'], ['type', 'Type'], ['label_role', 'Label or role'], ['email', 'Email'], ['phone', 'Phone'], ['latest_job', 'Latest job'], ['created_at', 'Created']];
export function splitName(name) {
  const p = String(name || '').trim().split(/\s+/);
  return { first_name: p[0] || '', last_name: p.slice(1).join(' ') };
}
export function listRows(contacts, { type = '', search = '' } = {}) {
  const s = String(search || '').trim().toLowerCase();
  const digitsOnly = s.replace(/\D/g, '');
  return contacts.filter(c => {
    if (type && String(c.contact_type || DEFAULT_TYPE).toLowerCase() !== type.toLowerCase()) return false;
    if (!s) return true;
    return [c.name, c.email, c.email2].some(v => String(v || '').toLowerCase().includes(s)) || (digitsOnly.length >= 3 && [c.phone, c.phone2].some(v => String(v || '').replace(/\D/g, '').includes(digitsOnly)));
  }).map(c => ({ ...c, ...splitName(c.name), type: c.contact_type || DEFAULT_TYPE, phone_text: phoneWithExt(c.phone, c.phone_ext) }));
}
// Row actions: View profile, View job (only when the contact has a job), Edit.
export function rowActions(c, base) {
  const out = [{ label: 'View profile', href: `${base}&contact=${c.id}` }];
  if (c.latest_job_id) out.push({ label: 'View job', href: `/field/job?${base.split('?')[1].split('&').filter(x => x.startsWith('project=')).join('&')}&job=${c.latest_job_id}` });
  out.push({ label: 'Edit', href: `${base}&contact=${c.id}&edit=1` });
  return out;
}

// ---------- export: CSV with a formula guard and an Excel XML sheet ----------
const guard = v => { const s = String(v ?? ''); return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; };
const csvCell = v => { const s = guard(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const EXPORT_HEADERS = ['First name', 'Last name', 'Type', 'Label or role', 'Email', 'Second email', 'Phone', 'Second phone', 'Latest job', 'Created'];
export function exportMatrix(contacts) {
  return contacts.map(c => { const n = splitName(c.name); return [n.first_name, n.last_name, c.contact_type || DEFAULT_TYPE, c.label_role || '', c.email || '', c.email2 || '', phoneWithExt(c.phone, c.phone_ext), phoneWithExt(c.phone2, c.phone2_ext), c.latest_job_code || '', c.created_at instanceof Date ? c.created_at.toISOString() : String(c.created_at || '')]; });
}
export const exportCsv = contacts => [EXPORT_HEADERS, ...exportMatrix(contacts)].map(r => r.map(csvCell).join(',')).join('\r\n');
const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Excel 2003 XML workbook: opens in Excel and Sheets, no library. Every cell is a string, so nothing runs as a formula.
export function exportExcelXml(contacts, sheet = 'Contacts') {
  const rows = [EXPORT_HEADERS, ...exportMatrix(contacts)].map(r => `<Row>${r.map(v => `<Cell><Data ss:Type="String">${xml(guard(v))}</Data></Cell>`).join('')}</Row>`).join('');
  return `<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="${xml(sheet).slice(0, 31)}"><Table>${rows}</Table></Worksheet></Workbook>`;
}
