// The one import for other lanes (Voice AI, lane 14, and the workflow engine). Everything goes through the same gates as the
// Phone page: telephony on, a Twilio connection, the workspace switch, consent / do-not-disturb, quiet hours and the daily cap.
// A call or text that a gate refuses comes back as { placed:false | sent:false, blocked:true, reason } and nothing leaves.
//
//   sendText(scope, { contact_id, body, channel: 'sms'|'whatsapp', media_urls })  -> { id, status, sent, reason? }
//   placeCall(scope, { contact_id, number_id?, bridge_to? })                       -> { placed, session_id?, reason? }
//   placeAiCall(scope, { contact_id, number_id?, agent_ref })                      -> same; TwiML comes from the registered handler
//   endCall(scope, { session_id }) / transferCall(scope, { session_id, to })
//   registerVoiceAiHandler({ inbound(ctx), outbound(ctx), ended(ctx) })           -> see ./voice-ai.js for the context shape
//   listCalls(scope, { range }) / contactCalls(scope, contactId)                   -> call sessions with recording details
//   status(scope)                                                                  -> which channels are on and why not
// scope = { workspaceId, projectId, userId }.
import { one } from '../../db.js';
import { tx, fail, idOf } from '../store.js';
import { draftText, deliverText } from './messages.js';
import * as C from './calls.js';
import * as S from './store.js';
import { cleanMedia } from './rules.js';

export { registerVoiceAiHandler, voiceAiHandler } from './voice-ai.js';
export { placeCall, endCall, transferCall, softphoneToken } from './calls.js';
export { status, switches, numberForVisitor } from './store.js';

export async function sendText(scope, input) {
  const channel = input.channel === 'whatsapp' ? 'whatsapp' : 'sms';
  const body = String(input.body ?? '').trim();
  if (!body || body.length > 10000) fail(400, 'Message must be 1 to 10,000 characters');
  const contact = await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!contact) fail(404, 'Contact not found');
  const id = await tx((db) => draftText(db, scope, contact, channel, body, { media: cleanMedia(input.media_urls) }));
  const out = await deliverText(scope, id);
  return { ...out, blocked: out.status === 'blocked' };
}
export const placeAiCall = (scope, input) => C.placeCall(scope, input, { kind: 'ai' });
export const listCalls = (scope, opts) => S.callReport(scope, opts);
export const contactCalls = (scope, contactId, limit) => S.contactSessions(scope, contactId, limit);
