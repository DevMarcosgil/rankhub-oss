// W3.2 D-A2-100: the messages a rental sends about its own bookings (confirmed, changed, cancelled) to the guest by email or text and to your team as an alert.
// A job per message, queued by rentals.js inside the booking's own transaction; every message is off until its owner switches it on. Nothing here bypasses
// a gate: a guest message is an ordinary draft sent through the same consent, quiet-hours, daily-limit and provider checks as any other (email-out.js deliver,
// phone/messages.js deliverText), so a guest without consent or an address is recorded as not sent, with the reason. The log table makes every
// (booking, message, change) go at most once. "Test send" never reaches a guest: it shows the message, filled with sample details, as an alert to the person who pressed it.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { config } from '../config.js';
import { tx, fail, idOf, activity } from './store.js';
import { openConversation, saveDraft, normalizeAddress } from './messaging.js';
import { deliver } from './email-out.js';
import { deliverText } from './phone/messages.js';
import { notify, managers } from './notifications.js';
import * as P from './rental-pricing.js';

const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || 'there';
const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const varsFor = (listing, b, contact, base = config.appUrl) => ({
  name: contact.name || '', first_name: firstName(contact.name), listing: listing.name, check_in: b.start_date, check_out: b.end_date, guests: String(b.guests), total: money(b.total_cents), business: listing.name,
  cancel_link: Number(listing.cancel_days) > 0 && b.cancel_secret && b.status === 'confirmed' ? `Need to cancel? ${base}${P.stayPath(listing.token, b.id, b.cancel_secret)}` : '',
});

// Called inside the booking transaction: one job per message switched on for this kind, queued after the commit.
export async function queueRentalNotices(db, scope, bookingId, kind, stamp) {
  const rows = await db.all('SELECT id FROM crm_rental_notices WHERE workspace_id=? AND project_id=? AND kind=? AND enabled=1', [scope.workspaceId, scope.projectId, kind]);
  for (const r of rows) {
    const payload = { key: `rentnote:${bookingId}:${r.id}:${stamp}`, bookingId: Number(bookingId), noticeId: Number(r.id), stamp: String(stamp).slice(0, 40) };
    db.after(() => enqueue(P.NOTICE_JOB, payload, { workspaceId: scope.workspaceId, dedupe: true }));
  }
}

// Sends one message for one booking. Returns a short outcome string (also written to the log).
export async function sendRentalNotice(job) {
  const { bookingId, noticeId, stamp } = job.payload;
  const W = job.workspace_id;
  const n = await one('SELECT * FROM crm_rental_notices WHERE id=? AND workspace_id=? AND enabled=1', [Number(noticeId), W]);
  if (!n) return 'message off or removed';
  const b = await one('SELECT * FROM crm_rental_bookings WHERE id=? AND workspace_id=? AND project_id=?', [Number(bookingId), W, n.project_id]);
  if (!b) return 'booking gone';
  if (n.kind !== 'cancelled' && b.status === 'cancelled') return 'booking cancelled';
  const listing = await one('SELECT * FROM crm_rental_listings WHERE id=? AND workspace_id=? AND project_id=?', [b.listing_id, W, n.project_id]);
  if (!listing) return 'listing gone';
  const claim = await q('INSERT IGNORE INTO crm_rental_notice_log (workspace_id, booking_id, notice_id, stamp, outcome) VALUES (?,?,?,?,?)', [W, b.id, n.id, String(stamp).slice(0, 40), 'sending']);
  if (!Number(claim.affectedRows)) return 'already sent for this booking and change';
  const finish = async (outcome) => { await q('UPDATE crm_rental_notice_log SET outcome=? WHERE booking_id=? AND notice_id=? AND stamp=? AND workspace_id=?', [String(outcome).slice(0, 200), b.id, n.id, String(stamp).slice(0, 40), W]); return outcome; };
  const contact = await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [b.contact_id, W, n.project_id]);
  if (!contact) return finish('guest contact gone');
  const scope = { workspaceId: W, projectId: Number(n.project_id), userId: null };
  const vars = varsFor(listing, b, contact);
  const subject = P.renderNotice(n.subject, vars).slice(0, 200);
  const body = P.renderNotice(n.body, vars).trim().slice(0, 1500);
  if (n.channel === 'inapp') {
    const to = await managers(W);
    const r = await notify(scope, to, { kind: 'workflow_notification', title: subject || P.KIND_LABEL[n.kind], body, url: `/crm/calendar-setup?project=${n.project_id}&tab=rentals&listing=${listing.id}` });
    return finish(`alert to ${r.notified} ${r.notified === 1 ? 'person' : 'people'}`);
  }
  const address = normalizeAddress(n.channel, n.channel === 'email' ? contact.email : contact.phone);
  if (!address) return finish(`no ${n.channel === 'email' ? 'email address' : 'mobile number'} on the guest`);
  const conv = await openConversation(scope, { contact_id: contact.id, channel: n.channel });
  const draft = await saveDraft(scope, { conversation_id: conv.id, subject: n.channel === 'email' ? subject : '', body, source_type: 'rental', source_name: listing.name.slice(0, 120), ...(n.channel === 'whatsapp' && n.wa_template ? { wa_template: n.wa_template } : {}) }); // Batch R2 D-A2-041
  const out = n.channel === 'email' ? await deliver(W, Number(draft.id), { projectId: scope.projectId }) : await deliverText(scope, Number(draft.id));
  return finish(out.sent ? 'sent' : `not sent: ${out.reason || out.status || 'blocked'}`);
}
registerJob(P.NOTICE_JOB, async (job) => ({ done: true, result: { outcome: await sendRentalNotice(job) } }));

// ---------- settings: the messages of a project ----------
export async function listNotices(scope) {
  return (await q('SELECT * FROM crm_rental_notices WHERE workspace_id=? AND project_id=? ORDER BY FIELD(kind, \'booked\', \'changed\', \'cancelled\'), audience, channel', [scope.workspaceId, scope.projectId]))
    .map((r) => ({ id: Number(r.id), kind: r.kind, audience: r.audience, channel: r.channel, enabled: !!Number(r.enabled), subject: r.subject, body: r.body, wa_template: r.wa_template || '' }));
}
export async function saveNotice(scope, input) {
  return tx(async (db) => {
    const existing = input.notice_id ? await db.get('SELECT * FROM crm_rental_notices WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.notice_id, 'Message'), scope.workspaceId, scope.projectId]) : null;
    if (input.notice_id && !existing) fail(404, 'Message not found');
    const v = P.cleanNotice(input, existing);
    try {
      if (existing) {
        await db.run('UPDATE crm_rental_notices SET kind=?, audience=?, channel=?, enabled=?, subject=?, body=?, wa_template=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [v.kind, v.audience, v.channel, v.enabled, v.subject, v.body, v.wa_template || '', existing.id, scope.workspaceId]);
        await activity(db, scope, 'rental_notice.updated', existing.id, `${v.kind} to ${v.audience} by ${v.channel}: ${v.enabled ? 'on' : 'off'}`);
        return { id: Number(existing.id) };
      }
      const r = await db.run('INSERT INTO crm_rental_notices (workspace_id, project_id, kind, audience, channel, enabled, subject, body, wa_template) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.kind, v.audience, v.channel, v.enabled, v.subject, v.body, v.wa_template || '']);
      await activity(db, scope, 'rental_notice.created', r.insertId, `${v.kind} to ${v.audience} by ${v.channel}: ${v.enabled ? 'on' : 'off'}`);
      return { id: r.insertId };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That message already exists'); throw e; }
  });
}
export async function deleteNotice(scope, input) {
  return tx(async (db) => {
    const n = await db.get('SELECT * FROM crm_rental_notices WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.notice_id, 'Message'), scope.workspaceId, scope.projectId]);
    if (!n) fail(404, 'Message not found');
    await db.run('DELETE FROM crm_rental_notices WHERE id=? AND workspace_id=?', [n.id, scope.workspaceId]);
    return { removed: true };
  });
}
// The starting messages, all off: the guest by email and your team by alert, for each of booked, changed and cancelled. Existing messages are left alone.
export async function seedNotices(scope) {
  let added = 0;
  for (const kind of P.NOTICE_KINDS) {
    for (const [audience, channel] of [['guest', 'email'], ['staff', 'inapp']]) {
      const d = P.defaultNotice(kind, audience, channel);
      const r = await q('INSERT IGNORE INTO crm_rental_notices (workspace_id, project_id, kind, audience, channel, enabled, subject, body) VALUES (?,?,?,?,?,0,?,?)', [scope.workspaceId, scope.projectId, kind, audience, channel, d.subject, d.body]);
      added += Number(r.affectedRows);
    }
  }
  return { added };
}
// Test send: the message, filled with sample details, shown to the person who asked as an alert. It never reaches a guest.
export async function testNotice(scope, input) {
  const n = await one('SELECT * FROM crm_rental_notices WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.notice_id, 'Message'), scope.workspaceId, scope.projectId]);
  if (!n) fail(404, 'Message not found');
  if (!scope.userId) fail(403, 'Sign in to send a test');
  const listing = input.listing_id ? await one('SELECT * FROM crm_rental_listings WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.listing_id, 'Listing'), scope.workspaceId, scope.projectId]) : await one('SELECT * FROM crm_rental_listings WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId]);
  const sample = { id: 0, start_date: '2030-01-10', end_date: '2030-01-13', guests: 2, total_cents: 45000, status: 'confirmed', cancel_secret: 'sample' };
  const vars = varsFor(listing || { name: 'Your listing', cancel_days: 0, token: '' }, sample, { name: 'Sample Guest' });
  const subject = P.renderNotice(n.subject, vars); const body = P.renderNotice(n.body, vars).trim();
  const r = await notify(scope, [Number(scope.userId)], { kind: 'workflow_notification', title: `Test: ${subject || P.KIND_LABEL[n.kind]}`, body: `This is how the ${n.audience === 'guest' ? 'guest' : 'team'} message reads (nothing was sent to anyone else):\n${body}` });
  return { sent_to_you: r.notified, subject, body };
}
