// W3.1 GHL-066 / D-A2-041: the messages a calendar sends about its own bookings (confirmation, rescheduled, cancelled, reminder) by email, text,
// WhatsApp, or as an alert for the team. A job per message, queued by calendar.js when a booking is made, moved or cancelled; a reminder waits until
// its time. Nothing here bypasses a gate: every customer message is an ordinary draft sent through the same consent, quiet-hours, daily-limit and
// provider checks as any other (email-out.js deliver, phone/messages.js deliverText), and a WhatsApp message goes through the existing Meta sender
// behind CRM_WHATSAPP_ENABLED, as an approved template when the 24-hour window is closed. A message the gate blocks is recorded with the reason
// and not retried behind anyone's back. The log table makes every (booking, message, start time) go at most once.
import { q, one } from '../db.js';
import { registerJob } from '../jobs.js';
import { config } from '../config.js';
import { manageToken, renderNotice, NOTICE_KIND_LABEL } from './calendar-w31-rules.js';
import { openConversation, saveDraft, normalizeAddress } from './messaging.js';
import { deliver } from './email-out.js';
import { deliverText } from './phone/messages.js';
import { notify, managers } from './notifications.js';

export const NOTICE_JOB = 'crm_calendar_notice';

const whenLabel = (ms, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(ms));
const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || 'there';

export function varsFor(cal, a, contact, base = config.appUrl) {
  const meeting = a.meeting_url ? `\nJoin: ${a.meeting_url}` : (a.meeting_choice ? (() => { try { const m = JSON.parse(a.meeting_choice); return m.value ? `\n${m.label}: ${m.value}` : `\n${m.label}`; } catch { return ''; } })() : '');
  return {
    name: contact.name || '', first_name: firstName(contact.name), calendar: cal.name, when: whenLabel(Number(a.start_ms), cal.timezone), business: cal.name,
    manage_link: `${base}/b/${cal.token}/manage/${a.id}?t=${manageToken(cal.booking_secret, a.id, a.request_key)}`, meeting,
  };
}

// Sends one message for one booking. Returns a short outcome string (also written to the log).
export async function sendNotice(job) {
  const { appointmentId, notificationId, startMs } = job.payload;
  const W = job.workspace_id;
  const n = await one('SELECT * FROM crm_calendar_notifications WHERE id=? AND workspace_id=? AND enabled=1', [Number(notificationId), W]);
  if (!n) return 'message off or removed';
  const a = await one('SELECT * FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [Number(appointmentId), W, n.project_id]);
  if (!a) return 'appointment gone';
  if (n.kind !== 'cancel' && a.status === 'cancelled') return 'appointment cancelled';
  if (n.kind === 'reminder' && Number(a.start_ms) !== Number(startMs)) return 'appointment moved; a newer reminder is queued';
  if (n.kind === 'reminder' && Number(a.start_ms) < Date.now()) return 'appointment already started';
  const cal = await one('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [a.calendar_id, W, n.project_id]);
  if (!cal || cal.deleted_at) return 'calendar deleted';
  const claim = await q('INSERT IGNORE INTO crm_calendar_notice_log (workspace_id, appointment_id, notification_id, start_ms, outcome) VALUES (?,?,?,?,?)', [W, a.id, n.id, Number(a.start_ms), 'sending']);
  if (!Number(claim.affectedRows)) return 'already sent for this booking and time';
  const finish = async (outcome) => { await q('UPDATE crm_calendar_notice_log SET outcome=? WHERE appointment_id=? AND notification_id=? AND start_ms=? AND workspace_id=?', [String(outcome).slice(0, 200), a.id, n.id, Number(a.start_ms), W]); return outcome; };
  const contact = await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [a.contact_id, W, n.project_id]);
  if (!contact) return finish('contact gone');
  const scope = { workspaceId: W, projectId: Number(n.project_id), userId: null };
  const vars = varsFor(cal, a, contact);
  const subject = renderNotice(n.subject, vars).slice(0, 200);
  const body = renderNotice(n.body, vars).trim().slice(0, 1500);
  if (n.channel === 'inapp') {
    const to = a.assigned_user_id ? [Number(a.assigned_user_id)] : cal.owner_user_id ? [Number(cal.owner_user_id)] : await managers(W);
    const r = await notify(scope, to, { kind: 'workflow_notification', title: subject || NOTICE_KIND_LABEL[n.kind], body, url: `/crm/calendars?project=${n.project_id}&tab=list&calendar=${cal.id}` });
    return finish(`alert to ${r.notified} ${r.notified === 1 ? 'person' : 'people'}`);
  }
  const address = normalizeAddress(n.channel, n.channel === 'email' ? contact.email : contact.phone);
  if (!address) return finish(`no ${n.channel === 'email' ? 'email address' : 'mobile number'} on the contact`);
  const conv = await openConversation(scope, { contact_id: contact.id, channel: n.channel });
  const draft = await saveDraft(scope, { conversation_id: conv.id, subject: n.channel === 'email' ? subject : '', body, source_type: 'calendar', source_name: cal.name.slice(0, 120), ...(n.channel === 'whatsapp' && n.wa_template ? { wa_template: n.wa_template } : {}) });
  const out = n.channel === 'email' ? await deliver(W, Number(draft.id), { projectId: scope.projectId }) : await deliverText(scope, Number(draft.id));
  return finish(out.sent ? 'sent' : `not sent: ${out.reason || out.status || 'blocked'}`);
}
registerJob(NOTICE_JOB, async (job) => ({ done: true, result: { outcome: await sendNotice(job) } }));
