// The interface lane 14 (Voice AI) calls. Lane 16 owns the telephony; Voice AI owns what the agent says.
//
// INBOUND: set a number's route to "voice_ai". When a call arrives (signed webhook, voice switch ON) the phone layer builds a
//   context and asks the registered handler for TwiML:
//     registerVoiceAiHandler({ inbound(ctx) -> TwiML string | null, outbound(ctx) -> TwiML string | null, ended(ctx) -> void })
//   ctx = { scope: { workspaceId, projectId }, number, session, contact, params, urls: { status, recording, voicemail } }
//   Returning null (or no handler) falls back to voicemail, so a call is never dropped on the floor.
//   TwiML helpers are in ./twiml.js (response, say, gather, record, hangup); ConversationRelay or <Connect><Stream> verbs can be
//   written by the handler directly.
// OUTBOUND: placeAiCall(scope, { contact_id, number_id?, agent_ref }) places a call (same gates as any outbound call) whose TwiML
//   comes from handler.outbound(ctx). agent_ref is an opaque string kept on the session note so the handler knows which agent.
// TEXT: sendText(scope, { contact_id, body, channel }) drafts a text in the contact's thread and sends it through the normal gate.
// Nothing here runs without CRM_TWILIO_ENABLED=1, a Twilio connection, and the workspace's switches. Status: built-needs-key.
let handler = null;
export function registerVoiceAiHandler(h) {
  if (h !== null && (typeof h !== 'object' || (typeof h.inbound !== 'function' && typeof h.outbound !== 'function'))) throw new Error('A Voice AI handler needs inbound() and/or outbound()');
  handler = h;
}
export const voiceAiHandler = () => handler;
export async function runHandler(kind, ctx) {
  const fn = handler?.[kind];
  if (typeof fn !== 'function') return null;
  try { const out = await fn(ctx); return typeof out === 'string' && out.startsWith('<?xml') && out.length < 20000 ? out : null; }
  catch { return null; }
}
