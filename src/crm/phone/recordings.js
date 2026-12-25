// GoHighLevel parity lane C (2026-11-13). GHL-046: play and download a call recording or a voicemail on the Calls tab and in the
// contact's call thread. GHL-758 (partial): a voicemail box per user, listed from the voicemails on the numbers assigned to that user.
// RankHub keeps only a recording's details (calls.js recordingStatus stores the carrier's https address, never the audio). The page
// shows a browser audio player that loads nothing until the person presses play (preload="none") and a download link; RankHub's
// server never fetches the audio. Only a Twilio recording address (api.twilio.com .../Recordings/RE...) gets a player; anything else
// gets none. Twilio serves the file without a login unless the account turned on basic authentication for media; with that on, the
// player cannot load it (RankHub does not proxy the audio). Flags: CRM_CALL_RECORDING_PLAYER and CRM_VOICEMAIL_BOXES, default off.
// Every query is scoped by workspace and project. Nothing here calls a carrier or sends anything.
import { config } from '../../config.js';
import { q } from '../../db.js';
import { workspaceDisabled } from '../../launch/feature-panel.js';

export const playerOn = () => config.crm?.callRecordingPlayer === true;
// Legacy reports include carrier addresses even with the server player off.
// Only an explicit workspace restriction also removes those addresses.
export const playbackBlocked = scope => workspaceDisabled(scope.workspaceId, 'crm_call_recording_player');
export const boxesOn = () => config.crm?.voicemailBoxes === true;
const REC = /^https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/(AC[0-9a-f]{32})\/Recordings\/(RE[0-9a-f]{32})(?:\.(?:mp3|wav|json))?$/i;

// The audio addresses for a stored recording URL, or null when it is not a Twilio recording address.
export function recordingMedia(url) {
  const m = REC.exec(String(url || '').trim());
  if (!m) return null;
  const mp3 = `https://api.twilio.com/2010-04-01/Accounts/${m[1]}/Recordings/${m[2]}.mp3`;
  return { src: mp3, download: mp3 };
}

// With voicemail boxes on, a voicemail plays only for an owner or admin, or for the user its number is assigned to (a company-line
// voicemail is the owner's). Without a viewer nobody is a manager, so only a voicemail on the viewer's own number plays. Off: no rule.
export function mayHear(viewer, assignedUserId) {
  if (!boxesOn()) return true;
  if (viewer && viewer.manager === true) return true;
  return !!(viewer && viewer.userId && assignedUserId != null && Number(assignedUserId) === Number(viewer.userId));
}

// The recordings of the call messages on one thread page: Map(message_id -> { src, download, seconds, voicemail }).
export async function recordingsForMessages(scope, messageIds, viewer = null) {
  const ids = [...new Set(messageIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 500);
  if (!ids.length || await playbackBlocked(scope)) return new Map();
  const boxes = boxesOn();
  const rows = await q(`SELECT s.message_id, s.recording_url, s.recording_sec, s.is_voicemail${boxes ? ', n.assigned_user_id' : ''} FROM crm_call_sessions s
    ${boxes ? 'LEFT JOIN crm_phone_numbers n ON n.id=s.number_id AND n.workspace_id=s.workspace_id AND n.project_id=s.project_id' : ''}
    WHERE s.workspace_id=? AND s.project_id=? AND s.recording_url<>'' AND s.message_id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
  const out = new Map();
  for (const r of rows) {
    if (Number(r.is_voicemail) === 1 && !mayHear(viewer, r.assigned_user_id)) continue;
    const media = recordingMedia(r.recording_url);
    if (media) out.set(Number(r.message_id), { ...media, seconds: Number(r.recording_sec) || 0, voicemail: Number(r.is_voicemail) === 1 });
  }
  return out;
}

// With boxes on, a voicemail the viewer may not hear loses its carrier address. Pure. Off: rows come back as they are.
export function hideVoicemails(calls, viewer = null) {
  if (!boxesOn()) return calls;
  return calls.map((c) => (Number(c.is_voicemail) === 1 && !mayHear(viewer, c.assigned_user_id) ? { ...c, recording_url: '' } : c));
}
// Adds .media to each call row that has a playable recording (the Calls tab and the report API); voicemails the viewer may not hear
// get none (hideVoicemails). Pure.
export function withMedia(calls, viewer = null) {
  return hideVoicemails(calls, viewer).map((c) => { const media = recordingMedia(c.recording_url); return media ? { ...c, media } : c; });
}

// ---------- GHL-758: voicemail boxes ----------
// box: 'mine' (numbers assigned to the viewer), 'company' (numbers assigned to nobody) or a user id. Only an owner or admin may open
// the company box or another user's box; anyone else always gets their own.
export function boxFor(input, { manager, userId }) {
  const v = String(input ?? 'mine');
  if (!manager) return { kind: 'user', userId: Number(userId) };
  if (v === 'company') return { kind: 'company' };
  if (/^\d{1,10}$/.test(v)) return { kind: 'user', userId: Number(v) };
  return { kind: 'user', userId: Number(userId) };
}
export async function voicemailBox(scope, box, { limit = 50 } = {}) {
  const who = box.kind === 'company' ? 'n.assigned_user_id IS NULL' : 'n.assigned_user_id=?';
  const args = [await playbackBlocked(scope), scope.workspaceId, scope.projectId, ...(box.kind === 'company' ? [] : [box.userId])];
  const rows = await q(`SELECT s.id, s.started_at, s.peer, IF(?, '', s.recording_url) AS recording_url, s.recording_sec, s.contact_id, c.name AS contact_name, n.e164, n.label
    FROM crm_call_sessions s JOIN crm_phone_numbers n ON n.id=s.number_id AND n.workspace_id=s.workspace_id AND n.project_id=s.project_id
    LEFT JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id AND c.project_id=s.project_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.is_voicemail=1 AND ${who} ORDER BY s.started_at DESC, s.id DESC LIMIT ?`, [...args, Math.max(1, Math.min(200, Number(limit) || 50))]);
  return withMedia(rows);
}
// The people a manager can pick a box for: users of this workspace who have a number of this project assigned.
export async function boxOwners(scope) {
  return q(`SELECT DISTINCT u.id, u.name FROM crm_phone_numbers n JOIN users u ON u.id=n.assigned_user_id AND u.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND n.project_id=? AND n.status<>'released' ORDER BY u.name LIMIT 100`, [scope.workspaceId, scope.projectId]);
}
