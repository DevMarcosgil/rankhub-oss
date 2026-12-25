// D-A5-050 (GHL parity W9.4, Batch T): FB/IG lead ads into the CRM. Leads already arrive through the Meta webhook
// (src/social/hooks.js) and become contacts; this module adds the per-form mapping of lead-form questions to CRM
// custom fields, a small log of every lead that arrived (imported, or skipped with the reason), and a "Sync now"
// that pulls a form's recent leads from Meta and runs them through the same import. Behind CRM_ADS_LEAD_SYNC;
// with the flag off the webhook behaves exactly as before and nothing here runs.
import { q, one } from '../db.js';
import { fail, tx, createContact } from '../crm/store.js';
import { saveValuesTx } from '../crm/depth.js';
import { config } from '../config.js';
import * as meta from '../integrations/meta.js';

export const leadSyncOn = () => config.crm?.adsLeadSync === true;
// Batch R2 D-A2-105: a lead form can also hand its leads a booking link (CRM_LEAD_BOOKING, its own flag — the map is edited
// under lead sync, but the link is applied whenever this flag is on and the form's map names a calendar).
export const leadBookingOn = () => config.crm?.leadBooking === true;
const need = () => { if (!leadSyncOn()) fail(404, 'Not available on this server.', 'not_found'); };

const cleanMapping = (input) => {
  const out = {};
  for (const [k, v] of Object.entries(input && typeof input === 'object' ? input : {})) {
    const from = String(k).trim().toLowerCase().slice(0, 80);
    const to = String(v || '').trim().slice(0, 60);
    if (from && to && /^[a-z][a-z0-9_]{0,59}$/.test(to)) out[from] = to;
  }
  if (Object.keys(out).length > 50) fail(400, 'Map at most 50 questions per form.');
  return out;
};

export async function saveFormMap(scope, { form_id, page_id = '', mapping = {}, booking_calendar_id } = {}) {
  need();
  const formId = String(form_id || '').trim().slice(0, 120);
  if (!formId) fail(400, 'Name the lead form id.');
  const map = cleanMapping(mapping);
  const text = JSON.stringify(map);
  // Batch R2 D-A2-105: the calendar whose booking link this form's leads get ('' = none). A key left out keeps what the map has.
  let bookingCalendarId;
  if (booking_calendar_id !== undefined) {
    if (booking_calendar_id === '' || booking_calendar_id === null) bookingCalendarId = null;
    else {
      bookingCalendarId = Number(booking_calendar_id);
      if (!Number.isSafeInteger(bookingCalendarId) || bookingCalendarId <= 0) fail(400, 'Choose a calendar for the booking link.');
      if (!await one('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [bookingCalendarId, scope.workspaceId, scope.projectId])) fail(400, 'That calendar is not in this project.');
    }
  }
  const prior = await one('SELECT id, booking_calendar_id FROM ad_lead_form_maps WHERE workspace_id=? AND project_id=? AND form_id=?', [scope.workspaceId, scope.projectId, formId]);
  if (prior) { await q('UPDATE ad_lead_form_maps SET page_id=?, mapping=?, booking_calendar_id=? WHERE id=? AND workspace_id=? AND project_id=?', [String(page_id || '').trim().slice(0, 120), text, bookingCalendarId !== undefined ? bookingCalendarId : prior.booking_calendar_id, prior.id, scope.workspaceId, scope.projectId]); return { id: Number(prior.id), form_id: formId, mapping: map, booking_calendar_id: bookingCalendarId !== undefined ? bookingCalendarId : (prior.booking_calendar_id ?? null), updated: true }; }
  const r = await q('INSERT INTO ad_lead_form_maps (workspace_id, project_id, form_id, page_id, mapping, created_by, booking_calendar_id) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, formId, String(page_id || '').trim().slice(0, 120), text, scope.userId ?? null, bookingCalendarId ?? null]);
  return { id: r.insertId, form_id: formId, mapping: map, booking_calendar_id: bookingCalendarId ?? null };
}

export async function listFormMaps(scope) {
  need();
  const rows = await q('SELECT id, form_id, page_id, mapping, booking_calendar_id, created_at FROM ad_lead_form_maps WHERE workspace_id=? AND project_id=? ORDER BY form_id LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => { let m = {}; try { m = JSON.parse(r.mapping || '{}'); } catch { m = {}; } return { ...r, booking_calendar_id: r.booking_calendar_id ?? null, mapping: m }; });
}
// Batch R2 D-A2-105: after a lead becomes a contact, leave the form's booking link with them as a DRAFT message (never sent —
// a person sends it, like every first message) and note it on the lead log. Returns the link, or null when the form names no
// calendar, the calendar is gone, or the contact has no reachable channel.
export async function draftBookingLink(scope, contactId, formId) {
  if (!leadBookingOn() || !contactId) return null;
  const m = await one('SELECT booking_calendar_id FROM ad_lead_form_maps WHERE workspace_id=? AND project_id=? AND form_id=?', [scope.workspaceId, scope.projectId, String(formId || '')]);
  if (!m?.booking_calendar_id) return null;
  const cal = await one('SELECT id, name, token FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND active=1 AND deleted_at IS NULL', [Number(m.booking_calendar_id), scope.workspaceId, scope.projectId]);
  if (!cal) return null;
  const contact = await one('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [Number(contactId), scope.workspaceId, scope.projectId]);
  if (!contact) return null;
  const channel = contact.phone ? 'sms' : contact.email ? 'email' : null;
  if (!channel) return null;
  const { openConversation, saveDraft } = await import('../crm/messaging.js');
  const link = `${String(config.appUrl || '').replace(/\/+$/, '')}/b/${cal.token}`;
  const conv = await openConversation(scope, { contact_id: contact.id, channel });
  const draft = await saveDraft(scope, { conversation_id: conv.id, subject: channel === 'email' ? `Book a time: ${cal.name}` : '', body: `Thanks for reaching out${contact.name ? `, ${String(contact.name).split(/\s+/)[0]}` : ''}! You can book a time here: ${link}`, source_type: 'lead', source_name: String(cal.name).slice(0, 120) });
  return { link, draft_id: Number(draft.id), calendar_id: Number(cal.id) };
}

export async function formMap(scope, formId) {
  const r = await one('SELECT mapping FROM ad_lead_form_maps WHERE workspace_id=? AND project_id=? AND form_id=?', [scope.workspaceId, scope.projectId, String(formId || '')]);
  if (!r) return {};
  try { return JSON.parse(r.mapping || '{}'); } catch { return {}; }
}

/** The custom-field values one lead carries under its form's mapping. Keys the project does not have as contact
 *  custom fields are reported as skipped, never written. Pure apart from the field lookup. */
export async function mappedValues(scope, lead) {
  const map = await formMap(scope, lead.formId);
  const entries = Object.entries(map).filter(([from]) => lead.fields && lead.fields[from] !== undefined && lead.fields[from] !== '');
  if (!entries.length) return { values: {}, skipped: [] };
  const known = new Set((await q("SELECT field_key FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='contact' AND archived_at IS NULL", [scope.workspaceId, scope.projectId])).map((r) => r.field_key));
  const values = {}; const skipped = [];
  for (const [from, to] of entries) {
    if (known.has(to)) values[to] = String(lead.fields[from]).slice(0, 2000);
    else skipped.push(`${from} -> ${to} (no such custom field)`);
  }
  return { values, skipped };
}

/** One log row per lead (idempotent on the lead id). Works on a tx handle or the pool. */
export async function logLead(dbOrScope, scope, { lead_id, form_id = '', contact_id = null, status = 'imported', reason = '' } = {}) {
  const run = dbOrScope && typeof dbOrScope.run === 'function' ? (sql, args) => dbOrScope.run(sql, args) : (sql, args) => q(sql, args);
  await run('INSERT IGNORE INTO ad_lead_log (workspace_id, project_id, lead_id, form_id, contact_id, status, reason) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, String(lead_id || '').slice(0, 120), String(form_id || '').slice(0, 120), contact_id ?? null, status === 'skipped' ? 'skipped' : 'imported', String(reason || '').slice(0, 300)]);
}

export async function listLeadLog(scope, { limit = 50 } = {}) {
  need();
  return q('SELECT id, lead_id, form_id, contact_id, status, reason, created_at FROM ad_lead_log WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT ?', [scope.workspaceId, scope.projectId, Math.min(200, Math.max(1, Number(limit) || 50))]);
}

export async function leadSeen(scope, leadId) {
  const r = await one('SELECT id FROM ad_lead_log WHERE workspace_id=? AND project_id=? AND lead_id=?', [scope.workspaceId, scope.projectId, String(leadId || '')]);
  return !!r;
}

/** Import one lead the same way the webhook does: find-or-create the contact, apply the form's mapping, log it.
 *  Returns 'imported' or 'skipped'. Used by Sync now; the webhook keeps its own in-transaction path. */
export async function importLead(scope, lead) {
  const f = lead.fields || {};
  const email = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(f.email || '')) ? String(f.email).trim().toLowerCase() : '';
  const phone = String(f.phone_number || f.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  let contact = email ? await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, email]) : null;
  if (!contact && !email && !phone) { await logLead(null, scope, { lead_id: lead.id, form_id: lead.formId, status: 'skipped', reason: 'No email or phone on the lead' }); return 'skipped'; }
  if (!contact) contact = await tx((db) => createContact(db, scope, { name: String(f.full_name || [f.first_name, f.last_name].filter(Boolean).join(' ') || email || phone).slice(0, 160), email: email || null, phone, source: 'facebook_ads' }));
  const { values, skipped } = await mappedValues(scope, lead);
  let reason = skipped.length ? `Skipped: ${skipped.join('; ')}` : '';
  if (Object.keys(values).length) await tx((db) => saveValuesTx(db, scope, 'contact', contact.id, values)).catch((e) => { reason = `Mapping not applied: ${String(e.message).slice(0, 160)}`; });
  await logLead(null, scope, { lead_id: lead.id, form_id: lead.formId, contact_id: contact.id, status: 'imported', reason });
  return 'imported';
}

/** "Sync now": pull a form's recent leads and import the ones not already logged, through the same contact +
 *  mapping path as the webhook. Returns counts; leads already in the log are counted as seen, not re-imported. */
export async function syncNow(scope, { form_id } = {}, { http, importLead: importer = importLead } = {}) {
  need();
  const formId = String(form_id || '').trim();
  if (!formId) fail(400, 'Name the lead form id.');
  const leads = await meta.leadsForForm(formId, { http });
  let imported = 0; let seen = 0; let skipped = 0;
  for (const lead of leads) {
    if (await leadSeen(scope, lead.id)) { seen++; continue; }
    const r = await importer(scope, lead);
    if (r === 'skipped') skipped++; else imported++;
  }
  return { form_id: formId, fetched: leads.length, imported, seen, skipped };
}
