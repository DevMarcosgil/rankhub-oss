// GoHighLevel parity lane C (2026-11-13). D-A2-015: which number a text goes out from. With CRM_SMS_FROM_NUMBER on, the sender is, in
// order: the number picked for that text, the number the conversation last went out from (so the contact keeps seeing one number),
// a number assigned to the person sending, and otherwise the old pick (local presence by area code). Every candidate must be an
// active number of the same project with the channel's capability. The send gate itself (consent, quiet hours, the daily limit, the
// switches) is unchanged: this only chooses between the project's own numbers. GHL-753 (partial): forward a number to the phone on a
// chosen RankHub user's profile (CRM_RING_USER_PHONE); the call is routed exactly as a forward to a typed number.
// Every query is scoped by workspace and project. Nothing here calls a carrier or sends anything.
import { config } from '../../config.js';
import { q, one } from '../../db.js';
import { fail, idOf } from '../store.js';
import { requireContactOwn } from '../../field/job-access.js'; // W1.7 D-A1-129: only-my-contacts logins
import * as R from './rules.js';
import * as W92 from './w92.js';

export const fromNumberOn = () => config.crm?.smsFromNumber === true;
export const ringUserOn = () => config.crm?.ringUserPhone === true;
export const boxesOn = () => config.crm?.voicemailBoxes === true;
const hasCap = (n, cap) => n.status === 'active' && String(n.capabilities || '').split(',').includes(cap);

// The sender for one text. Pure: numbers are the project's rows, the ids come from the message, the thread and the sender.
// Returns { number, why } or null (the caller keeps the old pick).
export function chooseFrom({ numbers, capability = 'sms', draftFromId = null, stickyFromId = null, userId = null }) {
  const usable = numbers.filter((n) => hasCap(n, capability));
  const byId = (id) => (id ? usable.find((n) => Number(n.id) === Number(id)) : null);
  const chosen = byId(draftFromId);
  if (chosen) return { number: chosen, why: 'chosen' };
  const sticky = byId(stickyFromId);
  if (sticky) return { number: sticky, why: 'conversation' };
  const mine = userId ? usable.find((n) => Number(n.assigned_user_id) === Number(userId)) : null;
  if (mine) return { number: mine, why: 'assigned' };
  return null;
}

// Inside deliverText's transaction. m is the message row (with conversation_id, from_number_id, created_by).
export async function pickFrom(db, scope, m, numbers, capability) {
  // The thread's number: the latest text that went out from one, or that the customer sent to one (receiveText records the number it
  // arrived on while this flag is on), so a reply to a customer who texted the main line goes out from the main line.
  const last = await db.get(`SELECT from_number_id FROM crm_messages WHERE workspace_id=? AND project_id=? AND conversation_id=?
    AND from_number_id IS NOT NULL AND ((direction='outbound' AND status IN ('sent','sending')) OR (direction='inbound' AND status='received')) AND id<>? ORDER BY id DESC LIMIT 1`, [scope.workspaceId, scope.projectId, m.conversation_id, m.id]);
  const pick = chooseFrom({ numbers, capability, draftFromId: m.from_number_id, stickyFromId: last?.from_number_id, userId: scope.userId ?? m.created_by ?? null });
  return pick ? pick.number : null;
}

// The numbers a person can pick on a text draft: the project's active numbers that can send texts.
export async function textNumbers(scope) {
  return q("SELECT id, e164, label, assigned_user_id, capabilities FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND status='active' AND FIND_IN_SET('sms', capabilities)>0 ORDER BY id", [scope.workspaceId, scope.projectId])
    .then((rows) => rows.map((n) => ({ ...n, display: R.pretty(n.e164) })));
}

// The sender picked for one draft (Conversations > Send, or the API). '' or 'auto' clears the pick.
export async function setDraftFrom(scope, input) {
  if (!fromNumberOn()) fail(409, 'Choosing the sending number is off on this server (CRM_SMS_FROM_NUMBER is not set).');
  const m = await one("SELECT m.id, c.contact_id FROM crm_messages m JOIN crm_conversations c ON c.id=m.conversation_id AND c.workspace_id=m.workspace_id AND c.project_id=m.project_id WHERE m.id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND m.channel='sms' AND m.status IN ('draft','blocked')", [idOf(input.message_id, 'Draft'), scope.workspaceId, scope.projectId]);
  if (!m) fail(404, 'Draft not found');
  await requireContactOwn(scope, m.contact_id, undefined, 'Draft not found'); // a draft on a contact outside this login's set answers like one that does not exist
  let numberId = null;
  if (input.from_number_id !== undefined && input.from_number_id !== '' && input.from_number_id !== 'auto') {
    const n = await one("SELECT id FROM crm_phone_numbers WHERE id=? AND workspace_id=? AND project_id=? AND status='active' AND FIND_IN_SET('sms', capabilities)>0", [idOf(input.from_number_id, 'Number'), scope.workspaceId, scope.projectId]);
    if (!n) fail(404, 'That number is not an active texting number of this project');
    numberId = Number(n.id);
  }
  await q('UPDATE crm_messages SET from_number_id=? WHERE id=? AND workspace_id=? AND project_id=?', [numberId, m.id, scope.workspaceId, scope.projectId]);
  return { message_id: Number(m.id), from_number_id: numberId };
}

// ---------- the user a number belongs to (Numbers tab) ----------
// Returns the user id to store (or null for the company). Refused while both flags that use it are off, unless nothing changes.
export async function assignedFor(db, scope, value, current) {
  const next = value === '' || value === null || value === 'none' ? null : Number(value);
  if (next === (current == null ? null : Number(current))) return current == null ? null : Number(current);
  if (!fromNumberOn() && !boxesOn()) fail(409, 'Numbers per user are off on this server (CRM_SMS_FROM_NUMBER or CRM_VOICEMAIL_BOXES is not set).');
  if (next === null) return null;
  if (!Number.isSafeInteger(next) || next <= 0) fail(400, 'Choose a person from the list');
  const u = await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [next, scope.workspaceId]);
  if (!u) fail(404, 'That person is not in this workspace');
  return Number(u.id);
}

// GHL-753: forward to the phone on a user's profile (Settings > Profile). Returns the E.164 number to store as forward_to.
export async function ringTarget(db, scope, userId) {
  if (!ringUserOn()) fail(409, 'Forwarding to a team member is off on this server (CRM_RING_USER_PHONE is not set).');
  const p = await db.get('SELECT p.phone FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id AND p.workspace_id=u.workspace_id WHERE u.id=? AND u.workspace_id=?', [Number(userId) || 0, scope.workspaceId]);
  if (!p) fail(404, 'That person is not in this workspace');
  const e164 = R.toE164(p.phone);
  if (!e164) fail(400, 'That person has no full phone number on their profile. Add it under Settings > Profile first.');
  // A member types their own profile phone, so it obeys the project's allowed calling countries like any forward-to number (fails open).
  const geo = await W92.callCountryCheck(scope, e164);
  if (!geo.ok) fail(409, `That person's profile phone cannot be used: ${geo.reason}`);
  return e164;
}

// The people of this workspace, for the "belongs to" and "forward to a team member" pickers. Phones are shown only as "has a phone",
// except to an owner or admin (showPhone), who sees the number a forward would ring before saving it.
export async function teamFor(scope, { showPhone = false } = {}) {
  const rows = await q("SELECT u.id, u.name, p.phone FROM users u LEFT JOIN user_profiles p ON p.user_id=u.id AND p.workspace_id=u.workspace_id WHERE u.workspace_id=? ORDER BY u.name LIMIT 200", [scope.workspaceId]);
  return rows.map((r) => ({ id: Number(r.id), name: r.name, has_phone: !!R.toE164(r.phone), ...(showPhone && R.toE164(r.phone) ? { phone: R.pretty(R.toE164(r.phone)) } : {}) }));
}
