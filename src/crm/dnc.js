// DNC-as-code (GTM Executors Phase 1, D11/D12) — the scrub inside the
// send path. eligibility() in src/crm/messaging.js calls scrubSend for
// every outbound sms/whatsapp, and every campaign send and workflow text
// releases through that one gate (deliverText). There is NO bypass: no
// flag, no override parameter, no admin exception — the only way off the
// list is removing the entry, which is itself a scoped, recorded write.
//
// Facts are gathered here; the ORDER of the decision is the pure
// scrubDecision in src/crm/dnc-rules.js (E.164 → suppression → registry
// → consent → quiet hours). Every block/defer is appended to
// crm_dnc_block_log with its reason. Design:
// docs/gtm-runners-phase1-design.md.
import { q, one } from '../db.js';
import { fail, idOf } from './store.js';
import { scrubDecision, DNC_REASON_TEXT } from './dnc-rules.js';
import { quietHoursVerdict, toE164 } from '../gtm/runners.js';

const KINDS = ['registry', 'suppression'];

function entryShape(row) {
  return {
    id: Number(row.id), phone: row.phone_e164, kind: row.kind,
    projectId: row.project_id != null ? Number(row.project_id) : null,
    reason: row.reason || '', source: row.source || '', createdAt: row.created_at,
  };
}

export async function addDncEntry(s, { phone, kind = 'registry', reason = '', source = 'manual' } = {}) {
  if (!KINDS.includes(kind)) fail(400, `DNC entry kind must be one of: ${KINDS.join(', ')}.`);
  const e164 = toE164(phone);
  if (!e164) fail(400, `'${phone}' is not a valid phone number.`);
  const projectId = kind === 'registry' ? null : s.projectId;
  const existing = projectId == null
    ? await one('SELECT * FROM crm_dnc_entries WHERE workspace_id = ? AND project_id IS NULL AND phone_e164 = ? AND kind = ?', [s.workspaceId, e164, kind])
    : await one('SELECT * FROM crm_dnc_entries WHERE workspace_id = ? AND project_id = ? AND phone_e164 = ? AND kind = ?', [s.workspaceId, projectId, e164, kind]);
  if (existing) return entryShape(existing);
  const ins = await q('INSERT INTO crm_dnc_entries (workspace_id, project_id, phone_e164, kind, reason, source, created_by) VALUES (?,?,?,?,?,?,?)',
    [s.workspaceId, projectId, e164, kind, String(reason || '').slice(0, 300), String(source || 'manual').slice(0, 60), s.userId ?? null]);
  const row = await one('SELECT * FROM crm_dnc_entries WHERE id = ? AND workspace_id = ?', [Number(ins.insertId), s.workspaceId]);
  return entryShape(row);
}

export async function removeDncEntry(s, entryId) {
  const id = idOf(entryId, 'DNC entry');
  const row = await one('SELECT * FROM crm_dnc_entries WHERE id = ? AND workspace_id = ?', [id, s.workspaceId]);
  if (!row) fail(404, 'DNC entry not found.');
  await q('DELETE FROM crm_dnc_entries WHERE id = ? AND workspace_id = ?', [id, s.workspaceId]);
  return { id };
}

export async function listDncEntries(s, { kind = null } = {}) {
  const rows = kind && KINDS.includes(kind)
    ? await q('SELECT * FROM crm_dnc_entries WHERE workspace_id = ? AND (project_id IS NULL OR project_id = ?) AND kind = ? ORDER BY id', [s.workspaceId, s.projectId, kind])
    : await q('SELECT * FROM crm_dnc_entries WHERE workspace_id = ? AND (project_id IS NULL OR project_id = ?) ORDER BY id', [s.workspaceId, s.projectId]);
  return rows.map(entryShape);
}

// The scrub itself. db is the caller's handle (the deliverText
// transaction, or the shared reader) so the block log commits with the
// send it stopped. Returns { verdict, reason, text } — text is the
// sender-facing wording eligibility() has always returned.
export async function scrubSend(db, scope, { contactId, channel, destination, now = new Date(), context = '' } = {}) {
  if (!['sms', 'whatsapp'].includes(channel)) return { verdict: 'allow', reason: '', text: '' };
  const get = db?.get ? db.get.bind(db) : one;
  const run = db?.run ? db.run.bind(db) : q;
  const e164 = toE164(destination);
  let suppressed = false;
  let registered = false;
  let consentGranted = false;
  let consentText = 'No recorded consent for this channel';
  let quiet = { defer: false, unknownTz: true };
  if (e164) {
    suppressed = !!(await get('SELECT id FROM crm_dnc_entries WHERE workspace_id = ? AND project_id = ? AND phone_e164 = ? AND kind = ?', [scope.workspaceId, scope.projectId, e164, 'suppression']));
    registered = !!(await get('SELECT id FROM crm_dnc_entries WHERE workspace_id = ? AND project_id IS NULL AND phone_e164 = ? AND kind = ?', [scope.workspaceId, e164, 'registry']));
    const consent = contactId != null
      ? await get('SELECT * FROM crm_consent WHERE contact_id = ? AND channel = ? AND workspace_id = ?', [contactId, channel, scope.workspaceId])
      : null;
    if (consent && consent.status === 'granted' && !Number(consent.suppressed) && consent.address === e164) consentGranted = true;
    else if (consent && consent.status === 'granted' && Number(consent.suppressed)) consentText = 'Address is suppressed (unsubscribed or bounced)';
    else if (consent && consent.status === 'granted') consentText = 'Consent was given for a different address';
    const contact = contactId != null ? await get('SELECT timezone FROM crm_contacts WHERE id = ? AND workspace_id = ?', [contactId, scope.workspaceId]) : null;
    quiet = quietHoursVerdict(contact?.timezone || '', now);
  }
  const decision = scrubDecision({ e164, suppressed, registered, consentGranted, quiet });
  if (decision.verdict === 'allow') return { verdict: 'allow', reason: '', text: '' };
  const text = decision.reason === 'no_consent' ? consentText : (DNC_REASON_TEXT[decision.reason] || decision.reason);
  await run('INSERT INTO crm_dnc_block_log (workspace_id, project_id, contact_id, phone_e164, channel, verdict, reason, context) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, contactId ?? null, e164, channel, decision.verdict, decision.reason, String(context || '').slice(0, 200)]);
  return { verdict: decision.verdict, reason: decision.reason, text };
}

export async function blockLog(s, { limit = 50 } = {}) {
  const lim = Math.min(200, Math.max(1, limit | 0));
  const rows = await q(`SELECT * FROM crm_dnc_block_log WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT ${lim}`, [s.workspaceId, s.projectId]);
  return rows.map((r) => ({
    id: Number(r.id), contactId: r.contact_id != null ? Number(r.contact_id) : null,
    phone: r.phone_e164, channel: r.channel, verdict: r.verdict, reason: r.reason,
    context: r.context || '', at: r.created_at,
  }));
}
