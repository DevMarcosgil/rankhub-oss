// Video meeting links on bookings (GHL parity wave 2, lane 18; GHL-063). A calendar can add no link, its own fixed link
// (copied onto the booking when it is made), or a per-booking link from Zoom — and, Batch R2 S-347 behind CRM_MEET_PROVIDERS,
// from Google Meet (an event with a Meet conference on the host's Google calendar) or Microsoft Teams (an online-meeting
// event on the host's Outlook calendar). The link is made after the booking is saved, by a queued job, so the visitor never
// waits on a provider and an outage never blocks a booking. While a provider is not connected for the host the booking is
// saved with meeting_status 'needs_key' and no link is invented.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { config } from '../config.js';
import { unseal, seal } from '../vault.js';
import { makeZoom, zoomConfigured, ZoomError } from '../integrations/zoom.js';
import { makeClient as makeGcalClient, GcalError } from '../integrations/gcal.js';
import * as outlook from '../integrations/outlook-calendar.js';
import { openTokens, sealTokens } from '../field/gcal-sync.js';

export const MEETING_JOB = 'crm_meeting_link';
export const zoomReady = () => zoomConfigured();
export const meetProvidersOn = () => config.crm?.meetProviders === true;
export const MEET_PROVIDERS = ['zoom', 'google_meet', 'teams'];

// Which per-booking provider an appointment asks for: the calendar's own setting, or the place the booker picked.
export function providerOf(a) {
  if (MEET_PROVIDERS.includes(a.meeting_provider)) return a.meeting_provider;
  try { const t = JSON.parse(a.meeting_choice || 'null')?.type; if (MEET_PROVIDERS.includes(t)) return t; } catch { /* not a choice */ }
  return null;
}
const connBinding = (r) => `crm_calendar_connection:${r.workspace_id}:${r.project_id}:${r.user_id}:${r.provider}`; // same binding as calendar-connections.js
async function googleMeetLink(a, hostId) {
  const account = await one("SELECT * FROM field_gcal_accounts WHERE workspace_id=? AND project_id=? AND user_id=? AND status='active'", [a.workspace_id, a.project_id, hostId]);
  if (!account) throw new GcalError('The host has not connected Google Calendar in Field.', { kind: 'needs_key' });
  let tokens;
  try { tokens = openTokens(account); } catch { throw new GcalError('The host\'s saved Google sign-in cannot be read.', { kind: 'needs_key' }); }
  const client = makeGcalClient({ tokens, onTokens: async (t) => { await q('UPDATE field_gcal_accounts SET tokens=? WHERE id=? AND workspace_id=?', [JSON.stringify(sealTokens(account.workspace_id, account.user_id, t)), account.id, account.workspace_id]); } });
  const r = await client.insert(account.calendar_id || 'primary', {
    summary: a.title || a.calendar_name, description: 'Booked on RankHub',
    start: { dateTime: new Date(Number(a.start_ms)).toISOString() }, end: { dateTime: new Date(Number(a.end_ms)).toISOString() },
    conferenceData: { createRequest: { requestId: `rh-meet-${a.id}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
  }, { conferenceDataVersion: 1 });
  const url = r.hangoutLink || (r.conferenceData?.entryPoints || []).find((e) => e.entryPointType === 'video')?.uri || '';
  if (!url) throw new GcalError('Google made the event but returned no Meet link.', { kind: 'other' });
  return url;
}
async function teamsLink(a, hostId) {
  const row = await one("SELECT * FROM crm_calendar_connections WHERE workspace_id=? AND project_id=? AND user_id=? AND provider='outlook' AND status='active'", [a.workspace_id, a.project_id, hostId]);
  if (!row) throw new outlook.OutlookError('The host has not connected Outlook.', { kind: 'needs_key' });
  let tokens;
  try { tokens = unseal(row.secret, connBinding(row)); } catch { throw new outlook.OutlookError('The host\'s saved Outlook sign-in cannot be read.', { kind: 'needs_key' }); }
  const client = outlook.makeClient({ tokens, onTokens: async (t) => { await q('UPDATE crm_calendar_connections SET secret=? WHERE id=? AND workspace_id=?', [JSON.stringify(seal(t, connBinding(row))), row.id, row.workspace_id]); } });
  const url = await client.createOnlineMeeting({ title: a.title || a.calendar_name, startMs: Number(a.start_ms), endMs: Number(a.end_ms), description: 'Booked on RankHub' });
  if (!url) throw new outlook.OutlookError('Outlook made the event but returned no Teams link.', { kind: 'other' });
  return url;
}

// Makes the link for one appointment. Idempotent: a booking that already has a link, or is cancelled, is left alone.
export async function makeMeetingLink(appointmentId, workspaceId, { zoom = makeZoom() } = {}) {
  const a = await one("SELECT a.*, c.timezone, c.meeting_provider, c.owner_user_id, c.name AS calendar_name FROM crm_appointments a JOIN crm_calendars c ON c.id=a.calendar_id AND c.workspace_id=a.workspace_id WHERE a.id=? AND a.workspace_id=?", [Number(appointmentId) || 0, Number(workspaceId) || 0]);
  if (!a) return { skipped: 'gone' };
  const provider = providerOf(a);
  if (a.meeting_url || a.status === 'cancelled' || !provider) return { skipped: 'nothing to do' };
  if (provider !== 'zoom' && !meetProvidersOn()) return { skipped: 'provider off' };
  const hostId = Number(a.assigned_user_id || a.owner_user_id || 0);
  try {
    const url = provider === 'zoom'
      ? (await zoom.createMeeting({ topic: a.title || a.calendar_name, startIso: new Date(Number(a.start_ms)).toISOString(), minutes: (Number(a.end_ms) - Number(a.start_ms)) / 60000, timezone: a.timezone })).join_url
      : provider === 'google_meet' ? await googleMeetLink(a, hostId) : await teamsLink(a, hostId);
    // Only fill an empty link: a second run that raced this one never overwrites it.
    await q("UPDATE crm_appointments SET meeting_url=?, meeting_status='ready' WHERE id=? AND workspace_id=? AND meeting_url IS NULL", [url, a.id, a.workspace_id]);
    return { status: 'ready', provider };
  } catch (e) {
    if (!(e instanceof ZoomError || e instanceof GcalError || e instanceof outlook.OutlookError)) throw e;
    const status = e.kind === 'needs_key' || e.kind === 'revoked' ? 'needs_key' : 'failed';
    await q('UPDATE crm_appointments SET meeting_status=? WHERE id=? AND workspace_id=?', [status, a.id, a.workspace_id]);
    return { status, provider, error: e.message };
  }
}
// A staff member retries a link that failed or was waiting for keys.
export async function retryMeetingLink(scope, appointmentId) {
  const a = await one("SELECT id, meeting_status, meeting_url FROM crm_appointments a WHERE id=? AND workspace_id=? AND project_id=?", [Number(appointmentId) || 0, scope.workspaceId, scope.projectId]);
  if (!a) return null;
  if (a.meeting_url) return { status: 'ready' };
  await q("UPDATE crm_appointments SET meeting_status='pending' WHERE id=? AND workspace_id=?", [a.id, scope.workspaceId]);
  await enqueue(MEETING_JOB, { key: `meeting:${a.id}:${Date.now()}`, appointmentId: Number(a.id) }, { workspaceId: scope.workspaceId, dedupe: true });
  return { status: 'pending' };
}
registerJob(MEETING_JOB, async (job) => ({ done: true, result: await makeMeetingLink(job.payload.appointmentId, job.workspace_id) }));
