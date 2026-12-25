// src/pm/facility-links.js — PM Facility Links (migration 895, 2026-12-20): the Beattyville facility lane
// productized for Classic Property Management, dark behind PM_FACILITY_LINKS=1 (default OFF; flag OFF =
// every endpoint in src/routes/pm-facility-links.js answers 404).
//
// Decisions built here (Marcos, 2026-12-20):
//   D1  The owner-financial link is SEPARATE from the owner portal (src/pm/portal.js): its own table
//       (pm_facility_links), own token kind, own revoke. The portal stays money-blind; nothing here
//       touches it.
//   D2  Owner AR truth is the PM lane: posted pm_charges minus the payments/credits on their CRM
//       invoices (crm_documents paid_cents/credited_cents — the same balance rule as
//       src/pm/charges.js listCharges and the tenant portal), aged by pm_charges.due_on into
//       current / 30 / 60 / 90+ buckets. Books journal lines gain no property_id; reconciliation
//       against Books project aging is a test, not a schema change.
//   D3  The owner-financial page shows BOTH, labeled: tenant receivables (primary headline) and the
//       owner statement position (secondary, built with buildOwnerStatement from
//       src/pm/owner-statements.js).
//   D4  The maintenance/worker link is PER-WORKER (one token per CRM contact, revocable per person)
//       and its view model is money-stripped before render (stripMoneyFields, Pack G style).
//   D7  Email reminders are send-capable through an injected sender, addressed to the CRM assignee
//       contact's email, lead time per rule (default 7 days). Nothing sends unless a caller injects a
//       sender AND the flag is on; the route additionally requires PM_FACILITY_REMINDERS=1 to send.
//   Tenant names/contacts NEVER appear in either view model (the standing portal.js rule): the AR
//   lines carry kind/period/due/balance only, and the worker model carries no tenant data at all.
// Money is integer cents throughout.
import { q, one } from '../db.js';
import { tx, fail } from '../crm/store.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { buildOwnerStatement } from './owner-statements.js';
import { resolveFacilitySettings } from '../field/facility-settings.js';
import { sharedPhotoIds } from '../field/portal.js';
import { createRequest } from './requests.js';

export const PM_FACILITY_LINKS_FLAG = 'PM_FACILITY_LINKS';
export const PM_FACILITY_REMINDERS_FLAG = 'PM_FACILITY_REMINDERS';
export function isPmFacilityLinksEnabled(env = process.env) {
  return String(env?.[PM_FACILITY_LINKS_FLAG] ?? '').trim() === '1';
}
export function isPmFacilityRemindersEnabled(env = process.env) {
  return String(env?.[PM_FACILITY_REMINDERS_FLAG] ?? '').trim() === '1';
}

const TOKEN = /^[a-f0-9]{32}$/;
export const LINK_KINDS = Object.freeze(['owner_financial', 'worker']);
export const linkPath = (kind, token) => (kind === 'owner_financial' ? `/share/owner-financial/${token}` : `/share/worker/${token}`);

// ---------- roles: mapped onto what already exists, never duplicated ----------
export const PM_FACILITY_ROLES = Object.freeze([
  { key: 'owner', label: 'Owner', maps_to: 'pm_ownerships contact (the existing PM owner role)' },
  { key: 'manager_coordinator', label: 'Manager-Coordinator', maps_to: 'existing staff/coordinator seat; receives reported problems' },
  { key: 'worker', label: 'Worker', maps_to: 'CRM contact assignee (facility card editor contacts) holding a per-worker link' },
]);

// ---------- the counted 7-step Classic onboarding ----------
export const ONBOARDING_STEPS = Object.freeze([
  { key: 'property', label: 'Property' },
  { key: 'units', label: 'Units' },
  { key: 'ownership', label: 'Ownership' },
  { key: 'template', label: 'Template select' },
  { key: 'cards', label: 'Task cards' },
  { key: 'people', label: 'People / roles' },
  { key: 'links', label: 'Links issued' },
]);

// ---------- brand-neutral starter library (D8: rental residential + hall/commercial) ----------
// Original wording written for this library; no congregation/SF card bodies are used as defaults.
const card = (code, title, frequency, due_months, due_day, role_key, instructions) =>
  Object.freeze({ code, title, frequency, due_months: Object.freeze(due_months), due_day, role_key, instructions });
export const STARTER_TEMPLATES = Object.freeze({
  rental_residential: Object.freeze({
    key: 'rental_residential', label: 'Rental residential', property_kind: 'residential',
    cards: Object.freeze([
      card('PMR-01', 'Change the HVAC filter', 'monthly', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 1, 'worker', 'Fit the filter size marked on the unit. Note the date on the filter frame and report any damage or unusual noise.'),
      card('PMR-02', 'Test smoke and carbon monoxide alarms', 'semiannual', [1, 7], 1, 'worker', 'Press the test button on every alarm. Replace batteries that chirp and report any alarm that fails to sound.'),
      card('PMR-03', 'Flush the water heater and check the anode rod', 'yearly', [3], 1, 'worker', 'Drain a few gallons from the tank, check for rust in the water, and inspect the anode rod. Report heavy sediment.'),
      card('PMR-04', 'Inspect the roof and clear the gutters', 'semiannual', [4, 10], 1, 'worker', 'From the ground and the roof edge, look for lifted shingles, blocked valleys and standing water in the gutters. Photograph anything doubtful.'),
      card('PMR-05', 'Walk the exterior lights and locks', 'quarterly', [1, 4, 7, 10], 1, 'worker', 'Check every exterior light after dark or by switch, and confirm each exterior door locks and latches cleanly.'),
      card('PMR-06', 'Check under every sink for leaks', 'quarterly', [2, 5, 8, 11], 1, 'worker', 'Run each tap, feel the supply lines and traps, and look for staining in the cabinet base. Report any dampness.'),
      card('PMR-07', 'Turnover readiness walk', 'yearly', [1], 1, 'manager_coordinator', 'Walk the home as a new resident would: paint, flooring, appliances, blinds and cleaning. List anything below standard.'),
      card('PMR-08', 'Annual safety and habitability inspection', 'yearly', [6], 1, 'manager_coordinator', 'Full walk of alarms, handrails, GFCI outlets, egress windows and ventilation. File the dated checklist on the property record.'),
    ]),
  }),
  hall_commercial: Object.freeze({
    key: 'hall_commercial', label: 'Hall / commercial', property_kind: 'commercial',
    cards: Object.freeze([
      card('PMH-01', 'Check emergency exits and egress lighting', 'monthly', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 1, 'worker', 'Open every exit door, confirm the panic hardware works and the exit signs and egress lights are lit. Keep every path clear.'),
      card('PMH-02', 'Check fire extinguisher tags and access', 'monthly', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 1, 'worker', 'Confirm each extinguisher is in place, the gauge reads in range, the tag is current and nothing blocks access.'),
      card('PMH-03', 'Change the hall HVAC filters', 'quarterly', [1, 4, 7, 10], 1, 'worker', 'Fit the filter size marked on each air handler. Note the date and report belt wear or unusual noise.'),
      card('PMH-04', 'Inspect the kitchen hood and grease traps', 'semiannual', [2, 8], 1, 'worker', 'Check hood filters and lights, look for grease build-up, and confirm the trap lids seal. Report build-up beyond a wipe-down.'),
      card('PMH-05', 'Check parking lot and walkway lighting', 'quarterly', [2, 5, 8, 11], 1, 'worker', 'After dark or by switch, confirm every lot and walkway light works. Note dark areas near entrances.'),
      card('PMH-06', 'Restroom fixture and supply check', 'monthly', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 1, 'worker', 'Run every tap and flush, check for leaks and running toilets, and restock soap, towels and tissue.'),
      card('PMH-07', 'Inspect seating and stage hardware', 'semiannual', [3, 9], 1, 'manager_coordinator', 'Check fixed seating anchors, stage edges, railings and cable runs. Tag anything loose for repair before the next event.'),
      card('PMH-08', 'Coordinate the annual fire alarm panel test', 'yearly', [5], 1, 'manager_coordinator', 'Book the licensed tester, notify occupants of the test window, and file the dated panel report on the property record.'),
    ]),
  }),
});

// ---------- pure date / schedule helpers ----------
const ISO = /^\d{4}-\d{2}-\d{2}$/;
export const isoOf = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const utcMs = (d) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
export const daysBetween = (from, to) => Math.round((utcMs(to) - utcMs(from)) / 86400000);
function addMonths(iso, months) {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}
// The next real due date for a month-precision card: the first due month on/after `from`, on due_day.
export function nextDueOnFromMonths(dueMonths, dueDay = 1, from) {
  const months = [...new Set((dueMonths || []).map(Number).filter((m) => m >= 1 && m <= 12))].sort((a, b) => a - b);
  if (!months.length || !ISO.test(String(from || ''))) return null;
  const day = Math.min(28, Math.max(1, Number(dueDay) || 1));
  const [fy, fm] = [Number(from.slice(0, 4)), Number(from.slice(5, 7))];
  for (let y = fy; y <= fy + 1; y++) {
    for (const m of months) {
      if (y === fy && m < fm) continue;
      const cand = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      if (cand >= from) return cand;
    }
  }
  return null;
}
const FREQ_MONTHS = { monthly: 1, quarterly: 3, semiannual: 6, yearly: 12 };
export function advanceDueOn(rule, completedOn) {
  const step = FREQ_MONTHS[rule?.frequency] || 12;
  let next = isoOf(rule?.next_due_on) || completedOn;
  do { next = addMonths(next, step); } while (next <= completedOn);
  return next;
}
// Calendar entries: PM rules with a real due date plot on that date; month-precision rules keep the
// Beattyville behavior (the 1st of each due month — nothing invented).
export function buildPmCardCalendar(rules, { year } = {}) {
  const y = Number(year) || new Date().getUTCFullYear();
  const out = [];
  for (const r of rules || []) {
    const due = isoOf(r.next_due_on);
    if (due) { out.push({ rule_id: Number(r.id), title: r.title || '', date: due, source: 'due_date' }); continue; }
    let months = r.due_months;
    if (typeof months === 'string') { try { months = JSON.parse(months); } catch { months = []; } }
    for (const m of months || []) out.push({ rule_id: Number(r.id), title: r.title || '', date: `${y}-${String(m).padStart(2, '0')}-01`, source: 'due_months' });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.rule_id - b.rule_id);
}

// ---------- staff (Classic): rendered task-cards + calendar page data ----------
// The page shows the property's cards (code, title, assignee, real due date, frequency),
// a calendar plotting real due dates via buildPmCardCalendar (month-precision legacy rules
// still plot on the 1st), and the completion history. The JSON API keeps the same data.
export async function propertyCardsPage(scope, propertyId, { year } = {}) {
  const property = await propertyRow(scope, propertyId);
  const rules = await q(`SELECT id, sf_code, title, frequency, due_months, next_due_on, assignee_name, reminder_lead_days
    FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=? AND active=1
    ORDER BY next_due_on IS NULL, next_due_on, id`, [scope.workspaceId, scope.projectId, Number(propertyId)]);
  const completions = await q(`SELECT rule_id, completed_on, completed_by_name, notes FROM pm_facility_card_completions
    WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id DESC LIMIT 100`, [scope.workspaceId, scope.projectId, Number(propertyId)]);
  const cards = rules.map((r) => ({
    id: Number(r.id), code: r.sf_code || '', title: r.title || '', frequency: r.frequency || '',
    assignee_name: r.assignee_name || '', due_on: isoOf(r.next_due_on),
    due_months: typeof r.due_months === 'string' ? JSON.parse(r.due_months || '[]') : (r.due_months || []),
  }));
  return {
    title: 'Task cards & calendar', property_id: Number(propertyId), property_name: property.name, theme: propertyPageTheme(),
    cards, calendar: buildPmCardCalendar(rules, { year }), year: Number(year) || new Date().getUTCFullYear(),
    completions: completions.map((c) => ({ rule_id: Number(c.rule_id), completed_on: isoOf(c.completed_on), completed_by_name: c.completed_by_name || '', notes: c.notes || '' })),
  };
}

// ---------- pure: owner AR (D2/D3) ----------
export const AR_BUCKETS = Object.freeze(['current', '30', '60', '90+']);
export function bucketForDue(dueOn, asOf) {
  const days = daysBetween(dueOn, asOf); // days past due
  if (days <= 0) return 'current';
  if (days <= 30) return '30';
  if (days <= 60) return '60';
  return '90+';
}
// charges: [{ kind, period, due_on, balance_cents }] — posted charges only, balances already net of
// payments/credits. Zero balances drop. Integer cents in, integer cents out.
export function computeOwnerAr(charges, asOf) {
  const buckets = { current: 0, '30': 0, '60': 0, '90+': 0 };
  const lines = [];
  let total = 0;
  for (const c of charges || []) {
    const balance = Number(c.balance_cents || 0);
    if (!balance) continue;
    const due = isoOf(c.due_on);
    const bucket = bucketForDue(due, asOf);
    buckets[bucket] += balance; total += balance;
    lines.push({ kind: c.kind || '', period: c.period || '', due_on: due, balance_cents: balance, bucket, days_past_due: Math.max(0, daysBetween(due, asOf)) });
  }
  lines.sort((a, b) => String(a.due_on).localeCompare(String(b.due_on)));
  return { as_of: asOf, total_cents: total, buckets, lines };
}

// ---------- pure: money stripping for the worker model (D4, Pack G style) ----------
const MONEY_KEY = /(cent|cost|price|amount|nte|fee|rent|balance|paid|credit|total|money|charge|invoice|deposit|draw)/i;
export function stripMoneyFields(value) {
  if (Array.isArray(value)) return value.map(stripMoneyFields);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) if (!MONEY_KEY.test(k)) out[k] = stripMoneyFields(v);
    return out;
  }
  return value;
}

// ---------- pure: reminder messages (D7) ----------
export function buildReminderMessages(rows) {
  const out = [];
  for (const r of rows || []) {
    const to = String(r.contact_email || '').trim();
    if (!to) continue;
    const due = isoOf(r.next_due_on);
    out.push({
      to, rule_id: Number(r.id), property_id: Number(r.property_id || 0),
      subject: `Maintenance due ${due}: ${r.title || 'task card'}`,
      text: `The task card "${r.title || ''}" for ${r.property_name || 'your property'} is due on ${due}. Please complete the card as written, or report a problem from your maintenance link.`,
      due_on: due,
    });
  }
  return out;
}

// ---------- theme (facility-settings resolver, default layer) ----------
export function propertyPageTheme() { return resolveFacilitySettings(null, null); }

// ---------- links: mint / read / revoke ----------
async function propertyRow(scope, propertyId) {
  const p = await one('SELECT * FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(propertyId), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Property not found');
  return p;
}
export async function mintFacilityLink(scope, { property_id, kind, contact_id } = {}) {
  if (!LINK_KINDS.includes(kind)) fail(400, `Link kind is one of: ${LINK_KINDS.join(', ')}`);
  const property = await propertyRow(scope, property_id);
  const contactId = Number(contact_id);
  if (!Number.isInteger(contactId) || contactId <= 0) fail(400, 'A CRM contact is required for this link');
  const contact = await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [contactId, scope.workspaceId, scope.projectId]);
  if (!contact) fail(404, 'Contact not found');
  const token = newHexToken();
  return tx(async (db) => {
    await db.run('UPDATE pm_facility_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND property_id=? AND kind=? AND contact_id=? AND revoked_at IS NULL',
      [scope.workspaceId, scope.projectId, property.id, kind, contactId]);
    const r = await db.run('INSERT INTO pm_facility_links (workspace_id, project_id, property_id, kind, contact_id, token_hash, token_hint, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, property.id, kind, contactId, hashToken(token), tokenHint(token), scope.userId ?? null]);
    return { id: Number(r.insertId), kind, property_id: Number(property.id), contact_id: contactId, token, path: linkPath(kind, token), hint: tokenHint(token) };
  });
}
export async function readFacilityLink(kind, token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t) || !LINK_KINDS.includes(kind)) return null;
  const row = await one(`SELECT l.*, c.name AS holder_name, p.name AS property_name
    FROM pm_facility_links l
    JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id AND c.project_id=l.project_id AND c.deleted_at IS NULL
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.archived_at IS NULL
    WHERE l.token_hash=? AND l.kind=? AND l.revoked_at IS NULL`, [hashToken(t), kind]);
  return row ? { ...row, token: t } : null;
}
export async function revokeFacilityLink(scope, { property_id, kind, contact_id } = {}) {
  const r = await q('UPDATE pm_facility_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND property_id=? AND kind=? AND contact_id=? AND revoked_at IS NULL',
    [scope.workspaceId, scope.projectId, Number(property_id), kind, Number(contact_id)]);
  if (!r.affectedRows) fail(404, 'No live link for that property, kind and contact');
  return { revoked: true, property_id: Number(property_id), kind, contact_id: Number(contact_id) };
}
export async function bumpFacilityLinkViews(link) { await q('UPDATE pm_facility_links SET views=views+1, last_viewed_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [link.id, link.workspace_id, link.project_id]); }
const scopeOf = (link) => ({ workspaceId: link.workspace_id, projectId: link.project_id, userId: null });

// ---------- owner-financial view (D2/D3) ----------
export async function ownerArForProperty(scope, propertyId, asOf) {
  const rows = await q(`SELECT c.kind, c.period, c.due_on, c.amount_cents, d.total_cents AS doc_total, d.paid_cents AS doc_paid, d.credited_cents AS doc_credited, d.status AS doc_status
    FROM pm_charges c
    JOIN pm_leases l ON l.id=c.lease_id AND l.workspace_id=c.workspace_id AND l.project_id=c.project_id
    LEFT JOIN crm_documents d ON d.id=c.document_id AND c.document_id<>0 AND d.workspace_id=c.workspace_id AND d.project_id=c.project_id
    WHERE c.workspace_id=? AND c.project_id=? AND l.property_id=? AND c.status='posted' ORDER BY c.due_on, c.id`, [scope.workspaceId, scope.projectId, Number(propertyId)]);
  const charges = rows.map((r) => {
    let balance;
    if (r.doc_status === 'issued' || r.doc_status === 'partial') balance = Number(r.doc_total || 0) - Number(r.doc_paid || 0) - Number(r.doc_credited || 0);
    else if (r.doc_status) balance = 0; // paid / void invoices are settled
    else balance = Number(r.amount_cents || 0); // posted with no invoice yet: the charge amount stands
    return { kind: r.kind, period: r.period, due_on: r.due_on, balance_cents: balance, paid_cents: Number(r.doc_paid || 0) };
  });
  return { ...computeOwnerAr(charges, asOf), paid_cents: charges.reduce((s, c) => s + c.paid_cents, 0), charges };
}
export async function ownerFinancialView(link, { asOf } = {}) {
  const scope = scopeOf(link);
  const day = asOf || new Date().toISOString().slice(0, 10);
  const ar = await ownerArForProperty(scope, link.property_id, day);
  // Secondary section (D3): the owner statement position for the current month, built with the
  // existing buildOwnerStatement from what was actually collected on this property's charges.
  const periodStart = `${day.slice(0, 7)}-01`;
  const periodEnd = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const entries = ar.charges.filter((c) => c.paid_cents > 0).map((c) => ({ kind: 'rent', amount_cents: c.paid_cents }));
  const statement = buildOwnerStatement({ propertyId: Number(link.property_id), propertyName: link.property_name, periodStart, periodEnd, ledgerEntries: entries });
  return {
    title: 'Owner financials', property_id: Number(link.property_id), property_name: link.property_name, owner_name: link.holder_name,
    theme: propertyPageTheme(),
    tenant_receivables: { label: 'Tenant receivables (amounts owed to this property)', total_cents: ar.total_cents, buckets: ar.buckets, lines: ar.lines, as_of: day },
    owner_statement: { label: 'Owner statement position (this month)', ...statement },
  };
}

// ---------- worker view (D4): same work-order source the owner portal reads ----------
export async function workerView(link) {
  const scope = scopeOf(link);
  const propertyId = Number(link.property_id);
  const wos = await q(`SELECT wo.id, wo.title, wo.status, wo.priority, wo.scheduled_start, wo.scheduled_end, wo.job_id, u.label AS unit_label
    FROM field_work_orders wo JOIN field_jobs j ON j.id=wo.job_id AND j.workspace_id=wo.workspace_id AND j.project_id=wo.project_id
    LEFT JOIN pm_units u ON u.id=wo.unit_id AND u.property_id=j.property_id AND u.workspace_id=wo.workspace_id AND u.project_id=wo.project_id
    WHERE wo.workspace_id=? AND wo.project_id=? AND j.property_id=? AND j.deleted_at IS NULL ORDER BY wo.id DESC LIMIT 200`,
  [scope.workspaceId, scope.projectId, propertyId]);
  const work_orders = [];
  for (const w of wos) {
    let photos = [];
    try { photos = (await sharedPhotoIds({ workspace_id: scope.workspaceId, project_id: scope.projectId, job_id: Number(w.job_id) })).map((id) => ({ id: Number(id) })); } catch { photos = []; }
    work_orders.push({ id: Number(w.id), title: w.title, status: w.status, priority: w.priority, scheduled: isoOf(w.scheduled_start), unit_label: w.unit_label || '', photos, photo_placeholder: photos.length ? '' : 'Picture Coming Soon' });
  }
  const rules = await q(`SELECT id, title, frequency, due_months, next_due_on, assignee_name FROM field_maintenance_rules
    WHERE workspace_id=? AND project_id=? AND property_id=? AND active=1 ORDER BY next_due_on IS NULL, next_due_on, id`, [scope.workspaceId, scope.projectId, propertyId]);
  const completions = await q(`SELECT rule_id, completed_on, completed_by_name, notes FROM pm_facility_card_completions
    WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id DESC LIMIT 50`, [scope.workspaceId, scope.projectId, propertyId]);
  const units = await q('SELECT id, label FROM pm_units WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY label, id', [scope.workspaceId, scope.projectId, propertyId]);
  const vm = {
    title: 'Maintenance', property_id: propertyId, property_name: link.property_name, worker_name: link.holder_name,
    theme: propertyPageTheme(),
    work_orders, units: units.map((u) => ({ id: Number(u.id), label: u.label })),
    task_cards: rules.map((r) => ({ id: Number(r.id), title: r.title, frequency: r.frequency, due_months: typeof r.due_months === 'string' ? JSON.parse(r.due_months || '[]') : r.due_months, due_on: isoOf(r.next_due_on), assignee_name: r.assignee_name || '' })),
    completions: completions.map((c) => ({ rule_id: Number(c.rule_id), completed_on: isoOf(c.completed_on), completed_by_name: c.completed_by_name || '', notes: c.notes || '' })),
    report_path: `/share/worker/${link.token}/report`,
  };
  // Zero financial data, enforced in the view model before anything renders (D4).
  return stripMoneyFields(vm);
}
export async function completeCardFromLink(link, ruleId, { notes = '', today } = {}) {
  const scope = scopeOf(link);
  const day = today || new Date().toISOString().slice(0, 10);
  const rule = await one('SELECT * FROM field_maintenance_rules WHERE id=? AND workspace_id=? AND project_id=? AND property_id=?', [Number(ruleId), scope.workspaceId, scope.projectId, Number(link.property_id)]);
  if (!rule) fail(404, 'Task card not found');
  const next = advanceDueOn(rule, day);
  await q('INSERT INTO pm_facility_card_completions (workspace_id, project_id, property_id, rule_id, completed_on, completed_by_name, notes) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, Number(link.property_id), rule.id, day, link.holder_name || '', String(notes || '').slice(0, 500)]);
  await q('UPDATE field_maintenance_rules SET next_due_on=?, last_reminded_on=NULL WHERE id=? AND workspace_id=? AND project_id=?', [next, rule.id, scope.workspaceId, scope.projectId]);
  return { rule_id: Number(rule.id), completed_on: day, next_due_on: next };
}
export async function reportProblemFromLink(link, { unit_id, description } = {}) {
  const scope = scopeOf(link);
  const units = await q('SELECT id FROM pm_units WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id', [scope.workspaceId, scope.projectId, Number(link.property_id)]);
  if (!units.length) fail(409, 'This property has no units to report against yet');
  const wanted = Number(unit_id || 0);
  const unit = units.find((u) => Number(u.id) === wanted) || units[0];
  return createRequest(scope, { unit_id: unit.id, contact_id: link.contact_id, description: String(description || ''), category: 'Minor repairs', priority: 'routine' });
}

// ---------- template instantiation through the existing card editor (D5) ----------
export async function instantiateTemplate(scope, propertyId, templateKey, { saveCard, listTemplates, fromDate } = {}) {
  const tpl = STARTER_TEMPLATES[templateKey];
  if (!tpl) fail(400, `Template is one of: ${Object.keys(STARTER_TEMPLATES).join(', ')}`);
  await propertyRow(scope, propertyId);
  if (typeof saveCard !== 'function') fail(500, 'Card editor service is required to seed task cards');
  const from = fromDate || new Date().toISOString().slice(0, 10);
  // Idempotent at both levels (2026-12-20 seeding fix): job templates are unique per
  // (workspace, project, name) in field_job_templates and createJobTemplate 409s when a
  // second property seeds the same starter titles, so an existing project template is
  // REUSED (passed as job_template_id) instead of recreated; and a property that already
  // has a card with a starter code keeps that card instead of gaining a duplicate.
  const existingRules = await q('SELECT id, sf_code, next_due_on FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=?',
    [scope.workspaceId, scope.projectId, Number(propertyId)]);
  const ruleByCode = new Map((existingRules || []).map((r) => [String(r.sf_code || ''), r]));
  const tplByName = new Map();
  if (typeof listTemplates === 'function') {
    const templates = await listTemplates(scope).catch(() => []);
    for (const t of (Array.isArray(templates) ? templates : [])) {
      const key = String(t?.name || '').trim().toLowerCase();
      if (key && Number(t?.id) > 0) tplByName.set(key, t);
    }
  }
  const created = [];
  for (const c of tpl.cards) {
    const nextDue = nextDueOnFromMonths(c.due_months, c.due_day, from);
    const prior = ruleByCode.get(String(c.code));
    if (prior) {
      created.push({ ...c, rule_id: Number(prior.id), next_due_on: isoOf(prior.next_due_on) || nextDue, reused: true });
      continue;
    }
    const payload = {
      title: c.title, frequency: c.frequency, due_months: [...c.due_months], sf_code: c.code, instructions: c.instructions,
      property_id: Number(propertyId), next_due_on: nextDue, reminder_lead_days: 7,
    };
    const existingTpl = tplByName.get(String(c.title).slice(0, 120).trim().toLowerCase());
    if (existingTpl) payload.job_template_id = Number(existingTpl.id);
    const saved = await saveCard(scope, payload);
    created.push({ ...c, rule_id: Number(saved.rule_id ?? saved.id), next_due_on: nextDue });
  }
  return { template_key: tpl.key, property_id: Number(propertyId), cards: created };
}

// ---------- onboarding state (counted / instrumented) ----------
function parseSteps(v) { if (v == null) return {}; if (typeof v === 'object') return v; try { const p = JSON.parse(String(v)); return p && typeof p === 'object' ? p : {}; } catch { return {}; } }
export async function getOnboarding(scope, propertyId) {
  await propertyRow(scope, propertyId);
  const row = await one('SELECT * FROM pm_facility_onboarding WHERE workspace_id=? AND project_id=? AND property_id=?', [scope.workspaceId, scope.projectId, Number(propertyId)]);
  const done = parseSteps(row?.steps_json);
  const steps = ONBOARDING_STEPS.map((s, i) => ({ index: i + 1, key: s.key, label: s.label, done: !!done[s.key], at: done[s.key]?.at || null }));
  return { property_id: Number(propertyId), template_key: row?.template_key || '', total_steps: ONBOARDING_STEPS.length, completed_count: steps.filter((s) => s.done).length, current_step: steps.filter((s) => s.done).length, steps };
}
export async function recordOnboardingStep(scope, propertyId, stepKey, data = {}) {
  const step = ONBOARDING_STEPS.find((s) => s.key === stepKey);
  if (!step) fail(400, `Step is one of: ${ONBOARDING_STEPS.map((s) => s.key).join(', ')}`);
  await propertyRow(scope, propertyId);
  const row = await one('SELECT * FROM pm_facility_onboarding WHERE workspace_id=? AND project_id=? AND property_id=?', [scope.workspaceId, scope.projectId, Number(propertyId)]);
  const done = parseSteps(row?.steps_json);
  done[stepKey] = { at: new Date().toISOString(), data: data && typeof data === 'object' ? data : {} };
  const completed = ONBOARDING_STEPS.filter((s) => done[s.key]).length;
  const templateKey = stepKey === 'template' ? String(data?.template_key || row?.template_key || '') : (row?.template_key || '');
  if (row) await q('UPDATE pm_facility_onboarding SET steps_json=?, current_step=?, template_key=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(done), completed, templateKey, row.id, scope.workspaceId, scope.projectId]);
  else await q('INSERT INTO pm_facility_onboarding (workspace_id, project_id, property_id, current_step, steps_json, template_key, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, Number(propertyId), completed, JSON.stringify(done), templateKey, scope.userId ?? null]);
  return getOnboarding(scope, propertyId);
}

// ---------- reminders (D7): send-capable, injected sender, flag-gated ----------
export async function dueReminderRows(scope, { asOf, propertyId = null } = {}) {
  const day = asOf || new Date().toISOString().slice(0, 10);
  return q(`SELECT r.id, r.title, r.next_due_on, r.property_id, c.email AS contact_email, c.name AS contact_name, p.name AS property_name
    FROM field_maintenance_rules r
    LEFT JOIN crm_contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id AND c.project_id=r.project_id
    JOIN pm_properties p ON p.id=r.property_id AND p.workspace_id=r.workspace_id AND p.project_id=r.project_id AND p.archived_at IS NULL
    WHERE r.workspace_id=? AND r.project_id=? AND r.active=1 AND r.property_id<>0 AND r.next_due_on IS NOT NULL
      AND r.next_due_on <= DATE_ADD(?, INTERVAL r.reminder_lead_days DAY)
      AND (r.last_reminded_on IS NULL OR r.last_reminded_on < DATE_SUB(r.next_due_on, INTERVAL r.reminder_lead_days DAY))
      ${propertyId ? 'AND r.property_id=?' : ''} ORDER BY r.next_due_on, r.id`,
  propertyId ? [scope.workspaceId, scope.projectId, day, Number(propertyId)] : [scope.workspaceId, scope.projectId, day]);
}
export async function sendDueReminders(scope, { asOf, send = null, env = process.env, propertyId = null } = {}) {
  if (!isPmFacilityLinksEnabled(env)) return { skipped: 'flag_off', sent: 0, messages: [] };
  const day = asOf || new Date().toISOString().slice(0, 10);
  const messages = buildReminderMessages(await dueReminderRows(scope, { asOf: day, propertyId }));
  if (typeof send !== 'function') return { dry_run: true, sent: 0, messages };
  let sent = 0;
  for (const m of messages) {
    await send({ to: m.to, subject: m.subject, text: m.text });
    await q('UPDATE field_maintenance_rules SET last_reminded_on=? WHERE id=? AND workspace_id=? AND project_id=?', [day, m.rule_id, scope.workspaceId, scope.projectId]);
    sent++;
  }
  return { sent, messages };
}

// ---------- rendering (standalone public pages; no EJS dependency) ----------
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const moneyText = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;
function pageShell(vm, body) {
  const primary = vm.theme?.theme?.primary || '#4a6da7';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(vm.title)} — ${esc(vm.property_name)}</title><style>body{font-family:system-ui,sans-serif;margin:0;background:${esc(vm.theme?.theme?.background || '#ffffff')};color:#1c2733}header{background:${esc(primary)};color:#fff;padding:20px}main{max-width:760px;margin:0 auto;padding:20px}section{background:#fff;border:1px solid #dbe3ec;border-radius:10px;padding:16px;margin:0 0 16px}h1{margin:0;font-size:22px}h2{margin:0 0 10px;font-size:17px}table{width:100%;border-collapse:collapse}td,th{padding:6px 4px;border-bottom:1px solid #eef2f6;text-align:left}.big{font-size:30px;font-weight:700}.muted{color:#5a6b7d}</style></head><body><header><h1>${esc(vm.property_name)}</h1><div>${esc(vm.title)}</div></header><main>${body}</main></body></html>`;
}
export function renderOwnerFinancialHtml(vm) {
  const ar = vm.tenant_receivables;
  const rows = ar.lines.map((l) => `<tr><td>${esc(l.kind)}</td><td>${esc(l.period)}</td><td>${esc(l.due_on)}</td><td>${esc(l.bucket)}</td><td>${moneyText(l.balance_cents)}</td></tr>`).join('');
  const st = vm.owner_statement;
  const body = `<p><a href="/share/owner-financial/${esc(vm.token_for_forms || '')}/pdf">Download PDF statement</a> \u2014 a snapshot of this page, generated on demand from the same live numbers.</p>
    <section><h2>${esc(ar.label)}</h2><div class="big">${moneyText(ar.total_cents)}</div>
    <table><tr><th>Current</th><th>30 days</th><th>60 days</th><th>90+ days</th></tr>
    <tr><td>${moneyText(ar.buckets.current)}</td><td>${moneyText(ar.buckets['30'])}</td><td>${moneyText(ar.buckets['60'])}</td><td>${moneyText(ar.buckets['90+'])}</td></tr></table>
    <table><tr><th>Kind</th><th>Period</th><th>Due</th><th>Bucket</th><th>Balance</th></tr>${rows || '<tr><td colspan="5">Nothing outstanding.</td></tr>'}</table>
    <p class="muted">Live as of ${esc(ar.as_of)}. This page updates as charges and payments are recorded.</p></section>
    <section><h2>${esc(st.label)}</h2>
    <table><tr><td>Collected this period</td><td>${moneyText(st.rent_collected_cents + st.other_income_cents)}</td></tr>
    <tr><td>Expenses</td><td>${moneyText(st.expenses_cents)}</td></tr>
    <tr><td>Management fee</td><td>${moneyText(st.management_fee_cents)}</td></tr>
    <tr><td>Suggested draw</td><td>${moneyText(st.suggested_draw_cents)}</td></tr>
    <tr><td>Closing balance</td><td>${moneyText(st.closing_balance_cents)}</td></tr></table>
    <p class="muted">Period ${esc(st.period_start)} to ${esc(st.period_end)}.</p></section>`;
  return pageShell(vm, body);
}
// Owner-statement PDF document for the shipped view-document PDF engine
// (src/engines/doc-pdf.js docPdf \u2014 the same engine behind the facility card/project
// PDFs). Built from the SAME view model the owner-financial page renders, so the
// snapshot's totals are the page's totals by construction. Owner-financial link
// only: the worker view model is money-stripped and never reaches this builder.
export function buildOwnerStatementPdfDoc(vm, generatedAt = new Date().toISOString()) {
  const ar = vm.tenant_receivables;
  const st = vm.owner_statement;
  return {
    brand: { name: 'RankHub \u2014 Property Management', color: '#33507e' },
    title: 'Owner statement',
    subtitle: `${vm.property_name} \u2014 prepared for ${vm.owner_name}`,
    generatedAt,
    period: `Live as of ${ar.as_of} \u2014 figures match the owner link page at generation time.`,
    sections: [
      {
        title: ar.label,
        kpis: [
          { label: 'Total outstanding', value: moneyText(ar.total_cents) },
          { label: 'Current', value: moneyText(ar.buckets.current) },
          { label: '30 days', value: moneyText(ar.buckets['30']) },
          { label: '60 days', value: moneyText(ar.buckets['60']) },
          { label: '90+ days', value: moneyText(ar.buckets['90+']) },
        ],
        tables: [{
          title: 'Open charges',
          columns: [
            { key: 'kind', label: 'Kind' }, { key: 'period', label: 'Period' },
            { key: 'due_on', label: 'Due' }, { key: 'bucket', label: 'Bucket' },
            { key: 'balance', label: 'Balance', align: 'right' },
          ],
          rows: ar.lines.map((l) => ({ kind: l.kind, period: l.period, due_on: l.due_on || '', bucket: l.bucket, balance: moneyText(l.balance_cents) })),
          note: ar.lines.length ? '' : 'Nothing outstanding.',
        }],
      },
      {
        title: st.label,
        kpis: [],
        tables: [{
          title: `Period ${st.period_start} to ${st.period_end}`,
          columns: [{ key: 'item', label: 'Item' }, { key: 'amount', label: 'Amount', align: 'right' }],
          rows: [
            { item: 'Collected this period', amount: moneyText(st.rent_collected_cents + st.other_income_cents) },
            { item: 'Expenses', amount: moneyText(st.expenses_cents) },
            { item: 'Management fee', amount: moneyText(st.management_fee_cents) },
            { item: 'Suggested draw', amount: moneyText(st.suggested_draw_cents) },
            { item: 'Closing balance', amount: moneyText(st.closing_balance_cents) },
          ],
        }],
      },
    ],
  };
}
export function renderWorkerHtml(vm) {
  const wos = vm.work_orders.map((w) => `<section><h2>${esc(w.title)}</h2><div>Status: ${esc(w.status)} · Priority: ${esc(w.priority)}${w.unit_label ? ` · Unit: ${esc(w.unit_label)}` : ''}${w.scheduled ? ` · Scheduled: ${esc(w.scheduled)}` : ''}</div><div>${w.photos.length ? `${w.photos.length} photo(s) on file` : esc(w.photo_placeholder || 'Picture Coming Soon')}</div></section>`).join('');
  const cards = vm.task_cards.map((c) => `<section><h2>${esc(c.title)}</h2><div>${c.due_on ? `Due: ${esc(c.due_on)}` : 'Scheduled by month'}${c.assignee_name ? ` · Assigned: ${esc(c.assignee_name)}` : ''}</div><form method="post" action="/share/worker/${esc(vm.token_for_forms || '')}/cards/${c.id}/complete"><label>Notes <input name="notes" maxlength="500"></label> <button type="submit">Mark complete</button></form></section>`).join('');
  const done = vm.completions.map((c) => `<div>${esc(c.completed_on)} — card ${c.rule_id} by ${esc(c.completed_by_name)}</div>`).join('');
  const units = vm.units.map((u) => `<option value="${u.id}">${esc(u.label)}</option>`).join('');
  const body = `${wos || '<section>No open work orders.</section>'}<h2>Task cards</h2>${cards || '<section>No task cards yet.</section>'}
    <section><h2>Completion history</h2>${done || '<div>Nothing completed yet.</div>'}</section>
    <section><h2>Report a problem</h2><form method="post" action="${esc(vm.report_path)}"><label>Unit <select name="unit_id">${units}</select></label><br><label>What is wrong?<br><textarea name="description" required maxlength="2000" rows="4" cols="50"></textarea></label><br><button type="submit">Send report</button></form></section>`;
  return pageShell(vm, body);
}
export function renderOnboardingHtml(state, { projectId } = {}) {
  const pid = Number(projectId);
  const hidden = `<input type="hidden" name="project_id" value="${pid}"><input type="hidden" name="property_id" value="${state.property_id}">`;
  const tplOptions = Object.values(STARTER_TEMPLATES).map((t) => `<option value="${t.key}">${esc(t.label)}</option>`).join('');
  // One form per step, so the whole stepper can be driven from this page (the step POST
  // answers JSON; the browser lands on that JSON, and Back returns here with the step done).
  const formFor = (st) => {
    // Template and Links are ACTIONS, not one-time checkboxes: their forms stay on the
    // page after the step is done. Re-applying a template is idempotent (project job
    // templates are reused, cards the property already has are skipped), and issuing a
    // link mints per (property, kind, contact) - mint revokes that contact's earlier
    // link of the same kind first, so links never duplicate. Hiding these two forms on
    // done (the old first line of this function) stranded owners: the Links step showed
    // only the revoke form, so a revoked or lost link could never be re-issued and a
    // second owner/worker could never be given one.
    if (st.key === 'template') return `<form method="post" action="/api/pm/facility/onboarding/step">${hidden}<input type="hidden" name="step" value="template"><label>Template <select name="template_key">${tplOptions}</select></label> <button type="submit">${st.done ? 'Re-apply template &amp; seed any missing cards' : 'Apply template &amp; seed cards'}</button></form>`;
    if (st.key === 'links') return `<form method="post" action="/api/pm/facility/onboarding/step">${hidden}<input type="hidden" name="step" value="links"><label>Owner contact id <input name="owner_contact_id" inputmode="numeric"></label> <label>Worker contact id <input name="worker_contact_id" inputmode="numeric"></label> <button type="submit">${st.done ? 'Issue links (a new link replaces that contact\u2019s earlier one)' : 'Issue both links'}</button></form>`;
    if (st.done) return '';
    return `<form method="post" action="/api/pm/facility/onboarding/step">${hidden}<input type="hidden" name="step" value="${st.key}"><button type="submit">Mark done</button></form>`;
  };
  const items = state.steps.map((st) => `<li>${st.done ? '\u2713' : '\u25cb'} Step ${st.index} of ${state.total_steps}: ${esc(st.label)}${st.done ? ` (done ${esc(String(st.at || '').slice(0, 10))})` : ''}${formFor(st)}</li>`).join('');
  const kindOptions = `<option value="owner_financial">Owner-financial link</option><option value="worker">Worker link</option>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Property onboarding</title></head><body><main>
    <h1>Property onboarding \u2014 property ${state.property_id}</h1>
    <p>${state.completed_count} of ${state.total_steps} steps complete.</p><ol>${items}</ol>
    <h2>Task cards</h2>
    <p><a href="/pm/facility/cards?project=${pid}&amp;property=${state.property_id}">View this property's task cards &amp; calendar</a> \u2014 cards are seeded by the Template step and edited through the card editor. (<a href="/api/pm/facility/cards?project=${pid}&amp;property=${state.property_id}">Same data as JSON</a>)</p>
    <h2>Revoke a link</h2>
    <form method="post" action="/api/pm/facility/links/revoke">${hidden}<label>Link <select name="kind">${kindOptions}</select></label> <label>Contact id <input name="contact_id" inputmode="numeric"></label> <button type="submit">Revoke link</button></form>
    <p>A revoked link answers 404 immediately. Issuing a new link for the same owner or worker also turns the earlier one off.</p>
    </main></body></html>`;
}
export function renderCardsCalendarHtml(vm, { projectId } = {}) {
  const pid = Number(projectId);
  const cardRows = vm.cards.map((c) => `<tr><td>${esc(c.code)}</td><td>${esc(c.title)}</td><td>${esc(c.assignee_name || '\u2014')}</td><td>${c.due_on ? esc(c.due_on) : `By month: ${esc((c.due_months || []).join(', '))}`}</td><td>${esc(c.frequency)}</td></tr>`).join('');
  // Calendar heading years come from the entries actually plotted, never from the
  // current/default year: a property seeded late in the year plots next year's dates,
  // and a "Calendar - <current year>" heading over next year's entries is simply wrong.
  const byYear = new Map();
  for (const e of vm.calendar) { const y = e.date.slice(0, 4); if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(e); }
  const monthsOf = (entries) => {
    const byMonth = new Map();
    for (const e of entries) { const m = e.date.slice(0, 7); if (!byMonth.has(m)) byMonth.set(m, []); byMonth.get(m).push(e); }
    return [...byMonth.entries()].map(([m, es]) => `<section><h3>${esc(m)}</h3>${es.map((e) => `<div>${esc(e.date)} \u2014 ${esc(e.title)}${e.source === 'due_months' ? ' <span class="muted">(month precision \u2014 plotted on the 1st)</span>' : ''}</div>`).join('')}</section>`).join('');
  };
  const months = [...byYear.entries()].map(([y, es]) => `<h2>Calendar \u2014 ${esc(y)}</h2>${monthsOf(es)}`).join('');
  const done = vm.completions.map((c) => {
    const card = vm.cards.find((k) => k.id === c.rule_id);
    const label = card ? `${card.code ? `${card.code} ` : ''}${card.title}` : `card ${c.rule_id}`;
    return `<div>${esc(c.completed_on)} \u2014 ${esc(label)} by ${esc(c.completed_by_name)}${c.notes ? ` \u2014 ${esc(c.notes)}` : ''}</div>`;
  }).join('');
  const body = `<p><a href="/pm/facility/onboarding?project=${pid}&amp;property=${vm.property_id}">Back to facility onboarding &amp; links</a></p>
    <section><h2>Task cards</h2><table><tr><th>Code</th><th>Card</th><th>Assigned to</th><th>Due</th><th>Frequency</th></tr>${cardRows || '<tr><td colspan="5">No task cards yet \u2014 seed them from the Template step of the onboarding page.</td></tr>'}</table></section>
    ${months || `<h2>Calendar \u2014 ${vm.year}</h2><section>Nothing scheduled.</section>`}
    <section><h2>Completion history</h2>${done || '<div>Nothing completed yet.</div>'}</section>`;
  return pageShell(vm, body);
}
