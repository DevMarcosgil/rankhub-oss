// Single-use booking links (GHL-578, the workflow action "Generate One Time Booking Link"). The link /b/o/<token> opens the
// calendar's normal booking page for one contact; the first booking made from it uses the link up, and a second one, or one
// after the expiry, is refused. The token is the credential (32 hex, random), so lookups go by token alone and never
// reveal anything about the contact beyond the name, email and phone the page prefills.
import { q, one } from '../db.js';

export const TOKEN = /^[a-f0-9]{32}$/;

// The link and who it is for, or null when it is unknown, used or expired. `now` is injectable for tests.
export async function readLink(token, now = new Date()) {
  if (!TOKEN.test(String(token || ''))) return null;
  const l = await one(`SELECT l.id, l.workspace_id, l.project_id, l.calendar_id, l.contact_id, l.expires_at, l.used_at, c.name, c.email, c.phone
    FROM crm_booking_links l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id WHERE l.token=? AND l.workspace_id>0`, [token]);
  if (!l || l.used_at || new Date(l.expires_at).getTime() <= now.getTime()) return null;
  return l;
}
// Uses the link up. true when this call is the one that did; false when it was already used, expired, or for another calendar.
export async function consume(token, calendarId, now = new Date()) {
  if (!TOKEN.test(String(token || ''))) return false;
  const r = await q('UPDATE crm_booking_links SET used_at=? WHERE token=? AND calendar_id=? AND used_at IS NULL AND expires_at>? AND workspace_id>0', [now, token, calendarId, now]);
  return r.affectedRows === 1;
}
// A booking that failed after the link was taken gives it back, so the person can try another time.
export async function release(token) {
  if (!TOKEN.test(String(token || ''))) return;
  await q('UPDATE crm_booking_links SET used_at=NULL WHERE token=? AND workspace_id>0', [token]);
}
