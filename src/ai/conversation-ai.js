// Conversation AI: a bot per project that answers inbound texts and emails in the Conversations inbox.
//
//   suggest mode (default)  the reply is saved as an ordinary DRAFT in the thread; a person reads, edits and sends it.
//   auto mode               the draft is handed to the normal send path (messaging.requestSend), which applies consent, the
//                           outbound email switch, quiet hours and the daily cap for email and the SMS gate for texts. The bot
//                           has no other way out, so auto mode can never reach a person the app would not already reach.
//
// The bot is OFF until an owner or admin turns it on, and auto mode needs a second, explicit confirmation. A message is answered
// at most once (unique per inbound message), a thread is paused by a hand-off word, a stop word, a reply limit or by hand, and
// a draft that names a price, phone number or web address the bot was not given, or breaks the brand word lists, is held.
import { q, one } from '../db.js';
import { fail, str, idOf, createTaskTx } from '../crm/store.js';
import * as messaging from '../crm/messaging.js';
import { config } from '../config.js';
import { enqueue } from '../jobs.js';
import * as kb from './knowledge.js';
import { runLlm } from './llm.js';
import { handoffReason, unsupportedClaims } from './text.js';

export const MODES = ['suggest', 'auto'];
export const CHANNEL_LIST = ['sms', 'email'];
export const FRESH_HOURS = 24; // the bot only answers messages that arrived in the last day, so turning it on never replies to old history
export const TICK_JOB = 'ai_tick';

// Starting points for the flow builder (GHL "flow templates"). They are instructions only; nothing here states a price,
// a licence, a promise or a figure. The owner edits them.
export const FLOW_TEMPLATES = [
  { key: 'lead_qualifier', label: 'Lead qualifier', summary: 'Greets a new inquiry, asks what they need and where, and hands the details to your team.',
    instructions: 'Greet the customer warmly. Find out what work they need, the address or town, and when they would like it done. Ask one question at a time. When you have those three things, say a team member will confirm the next step. Do not quote prices or promise dates.' },
  { key: 'booking', label: 'Appointment booking', summary: 'Moves a ready customer to a booking link or one of the open times it was given.', booking: 1,
    instructions: 'Help the customer book. Offer the open times you are given or the booking link, and nothing else. Confirm which time they pick. If no time works, say a team member will follow up. Never invent a time.' },
  { key: 'faq', label: 'Answer common questions', summary: 'Answers only from the knowledge base and says so when it does not know.',
    instructions: 'Answer the customer\'s question using only the knowledge passages provided. If the passages do not cover it, say you will have a team member reply, and do not guess.' },
  { key: 'estimate_followup', label: 'Estimate follow-up', summary: 'Checks in on a sent estimate and answers simple questions.', followup_hours: 48,
    instructions: 'Check in politely on an estimate the customer received. Answer questions only from the knowledge passages. If they want to talk through the numbers, say a team member will call. Never restate or change a price.' },
  { key: 'review_request', label: 'Review thank-you', summary: 'Thanks a finished customer and points to the review link you provide.',
    instructions: 'Thank the customer for their business. If they ask how to leave a review, give only the review link written in your instructions. Do not offer anything in exchange for a review.' },
];

// GHL's guided form setup: plain answers become the instruction text. Deterministic, no model call.
export function guidedInstructions(a = {}) {
  const t = (v, n = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const lines = [];
  const biz = t(a.business_name, 100);
  lines.push(`You answer customer messages for ${biz || 'the business'}. Be ${t(a.tone, 40) || 'friendly and professional'}, brief and clear.`);
  if (t(a.services)) lines.push(`Services: ${t(a.services, 400)}.`);
  if (t(a.service_area)) lines.push(`Service area: ${t(a.service_area, 200)}.`);
  if (t(a.hours)) lines.push(`Hours: ${t(a.hours, 200)}.`);
  if (t(a.goal)) lines.push(`Your goal in each conversation: ${t(a.goal, 200)}.`);
  if (t(a.never_say)) lines.push(`Never discuss or promise: ${t(a.never_say, 300)}.`);
  if (t(a.handoff_when)) lines.push(`Hand the conversation to a person when: ${t(a.handoff_when, 300)}.`);
  lines.push('Use only facts you were given. If you do not know, say a team member will follow up. Never make up prices, dates or availability.');
  return lines.join('\n').slice(0, 4000);
}

const csv = (v) => [...new Set(String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
const flag = (v) => ['1', 'true', 'on', 1, true].includes(v) ? 1 : 0;

const botDefaults = () => ({ enabled: 0, mode: 'suggest', channels: ['sms', 'email'], persona: '', instructions: '', use_kb: 1, booking: 0, calendar_id: null, followup_hours: 0, max_followups: 2, max_auto_per_thread: 5, handoff_words: '', template_key: '', saved: false });
export async function getBot(scope) {
  const r = await one('SELECT * FROM crm_ai_bots WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!r) return botDefaults();
  return { ...r, enabled: Number(r.enabled), channels: csv(r.channels).filter((c) => CHANNEL_LIST.includes(c)), use_kb: Number(r.use_kb), booking: Number(r.booking), followup_hours: Number(r.followup_hours), max_followups: Number(r.max_followups), max_auto_per_thread: Number(r.max_auto_per_thread), instructions: r.instructions || '', saved: true };
}
export async function saveBot(scope, input) {
  const cur = await getBot(scope);
  const mode = input.mode === undefined ? cur.mode : (MODES.includes(input.mode) ? input.mode : fail(400, 'Mode is suggest or auto'));
  if (mode === 'auto' && cur.mode !== 'auto' && !flag(input.confirm_auto)) fail(400, 'Auto-reply needs the confirmation box ticked: the bot will answer customers without a person reading each reply first (the normal consent and sending rules still apply).');
  let channels = cur.channels;
  if (input.channels !== undefined) {
    channels = (Array.isArray(input.channels) ? input.channels : csv(input.channels)).map((c) => String(c).toLowerCase()).filter((c) => CHANNEL_LIST.includes(c));
    if (!channels.length) fail(400, 'Pick at least one channel: sms or email');
  }
  const num = (v, d, lo, hi, label) => { if (v === undefined || v === '') return d; const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} must be a whole number from ${lo} to ${hi}`); return n; };
  const followup = num(input.followup_hours, cur.followup_hours, 0, 720, 'Follow-up wait (hours)');
  const maxFollow = num(input.max_followups, cur.max_followups, 0, 5, 'Follow-ups per thread');
  const maxAuto = num(input.max_auto_per_thread, cur.max_auto_per_thread, 1, 20, 'Replies per thread');
  let calendarId = cur.calendar_id;
  if (input.calendar_id !== undefined) {
    if (input.calendar_id === '' || input.calendar_id === null) calendarId = null;
    else {
      const cal = await one('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.calendar_id, 'Calendar'), scope.workspaceId, scope.projectId]);
      if (!cal) fail(404, 'Calendar not found');
      calendarId = cal.id;
    }
  }
  const booking = input.booking === undefined ? cur.booking : flag(input.booking);
  if (booking && !calendarId) fail(400, 'Pick the calendar the bot may offer for booking');
  const instructions = input.instructions === undefined ? cur.instructions : str(input.instructions, { max: 4000, label: 'Instructions' });
  const persona = input.persona === undefined ? cur.persona : str(input.persona, { max: 80, label: 'Name the bot signs with' });
  const handoff = input.handoff_words === undefined ? cur.handoff_words : str(input.handoff_words, { max: 300, label: 'Hand-off words' });
  const template = input.template_key === undefined ? cur.template_key : (input.template_key === '' || FLOW_TEMPLATES.some((t) => t.key === input.template_key) ? input.template_key : fail(400, 'Unknown template'));
  const enabled = input.enabled === undefined ? cur.enabled : flag(input.enabled);
  if (enabled && !instructions.trim()) fail(400, 'Write the bot\'s instructions first (or start from a template). A bot with no instructions is not turned on.');
  const useKb = input.use_kb === undefined ? cur.use_kb : flag(input.use_kb);
  await q(`INSERT INTO crm_ai_bots (workspace_id, project_id, enabled, mode, channels, persona, instructions, use_kb, booking, calendar_id, followup_hours, max_followups, max_auto_per_thread, handoff_words, template_key, updated_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), mode=VALUES(mode), channels=VALUES(channels), persona=VALUES(persona), instructions=VALUES(instructions), use_kb=VALUES(use_kb), booking=VALUES(booking), calendar_id=VALUES(calendar_id),
    followup_hours=VALUES(followup_hours), max_followups=VALUES(max_followups), max_auto_per_thread=VALUES(max_auto_per_thread), handoff_words=VALUES(handoff_words), template_key=VALUES(template_key), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, enabled, mode, channels.join(','), persona, instructions, useKb, booking, calendarId, followup, maxFollow, maxAuto, handoff, template, scope.userId ?? null]);
  if (enabled) await ensureTickJob();
  return getBot(scope);
}
export function applyTemplate(key) {
  const t = FLOW_TEMPLATES.find((x) => x.key === key);
  if (!t) fail(404, 'Unknown template');
  return { template_key: t.key, instructions: t.instructions, booking: t.booking ?? 0, followup_hours: t.followup_hours ?? 0 };
}
// Prompt optimizer (GHL-617): rewrites the owner's instructions to be clearer. Returns text for the owner to accept; saves nothing.
export async function optimizePrompt(scope, input) {
  const text = str(input.instructions, { max: 4000, min: 10, label: 'Instructions' });
  const r = await runLlm(scope, { feature: 'setup', maxTokens: 900,
    system: 'You improve instructions for a customer-messaging assistant at a small local business. Rewrite the instructions so they are specific, short and unambiguous: what to do, what never to do, when to hand off to a person. Keep every fact the owner wrote and add none. Reply with only the rewritten instructions.',
    user: text });
  return { instructions: r.text.slice(0, 4000), usage: r.usage };
}

// ---------- threads ----------
export async function setThreadPaused(scope, input) {
  const conv = await one('SELECT id FROM crm_conversations WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.conversation_id, 'Conversation'), scope.workspaceId, scope.projectId]);
  if (!conv) fail(404, 'Conversation not found');
  const paused = flag(input.paused);
  const reason = paused ? (String(input.reason || '').trim().slice(0, 160) || 'Paused by a person') : '';
  await upsertThread(scope, conv.id, { paused, reason });
  return { conversation_id: conv.id, paused, reason };
}
async function upsertThread(scope, conversationId, { lastInbound = null, paused = null, reason = null, replyInc = 0, resetFollowups = false, followupInc = 0, touchAi = false } = {}) {
  await q(`INSERT INTO crm_ai_threads (workspace_id, project_id, conversation_id, last_inbound_id, paused, paused_reason, replies, followups, last_ai_at) VALUES (?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE last_inbound_id=GREATEST(last_inbound_id, VALUES(last_inbound_id)), paused=IF(?, VALUES(paused), paused), paused_reason=IF(?, VALUES(paused_reason), paused_reason),
      replies=replies+?, followups=IF(?, 0, followups+?), last_ai_at=IF(?, CURRENT_TIMESTAMP(3), last_ai_at), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, conversationId, lastInbound ?? 0, paused ?? 0, reason ?? '', replyInc, followupInc, touchAi ? new Date() : null,
    paused === null ? 0 : 1, reason === null ? 0 : 1, replyInc, resetFollowups ? 1 : 0, followupInc, touchAi ? 1 : 0]);
}
export async function threadStatus(scope, conversationId) {
  const t = await one('SELECT paused, paused_reason, replies, followups, last_ai_at FROM crm_ai_threads WHERE conversation_id=? AND workspace_id=? AND project_id=?', [idOf(conversationId, 'Conversation'), scope.workspaceId, scope.projectId]);
  return t ? { paused: !!Number(t.paused), reason: t.paused_reason, replies: Number(t.replies), followups: Number(t.followups), last_ai_at: t.last_ai_at } : { paused: false, reason: '', replies: 0, followups: 0, last_ai_at: null };
}
export async function recentActivity(scope) {
  const suggestions = await q(`SELECT s.id, s.conversation_id, s.kind, s.mode, s.status, s.reason, s.body, s.created_at, c.name AS contact_name, v.channel
    FROM crm_ai_suggestions s JOIN crm_conversations v ON v.id=s.conversation_id AND v.workspace_id=s.workspace_id JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.id DESC LIMIT 40`, [scope.workspaceId, scope.projectId]);
  const paused = await q(`SELECT t.conversation_id, t.paused_reason, t.replies, t.updated_at, c.name AS contact_name FROM crm_ai_threads t JOIN crm_conversations v ON v.id=t.conversation_id AND v.workspace_id=t.workspace_id
    JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id WHERE t.workspace_id=? AND t.project_id=? AND t.paused=1 ORDER BY t.updated_at DESC LIMIT 40`, [scope.workspaceId, scope.projectId]);
  return { suggestions, paused };
}
export async function dismissSuggestion(scope, input) {
  const s = await one('SELECT * FROM crm_ai_suggestions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.suggestion_id, 'Suggestion'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Suggestion not found');
  if (s.status === 'pending' && s.draft_message_id) await messaging.discardDraft(scope, { message_id: s.draft_message_id }).catch(() => {});
  await q("UPDATE crm_ai_suggestions SET status='dismissed' WHERE id=? AND workspace_id=? AND project_id=? AND status IN ('pending','held','blocked','failed')", [s.id, scope.workspaceId, scope.projectId]);
  return { id: s.id };
}
export async function retrySuggestion(scope, input) {
  const r = await q("DELETE FROM crm_ai_suggestions WHERE id=? AND workspace_id=? AND project_id=? AND status='failed'", [idOf(input.suggestion_id, 'Suggestion'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Only a failed suggestion can be retried');
  return { ok: true };
}

// ---------- the prompt ----------
// Pure, so tests can pin what the model is told.
export function buildPrompt({ bot, business = '', contactName = '', channel, kind = 'reply', messages = [], hits = [], slots = [], bookingLink = '' }) {
  const who = bot.persona || business || 'the business';
  const rules = [
    `You write the next message from ${who}${business && bot.persona ? ` (${business})` : ''} to a customer, by ${channel === 'email' ? 'email' : 'text message'}.`,
    kind === 'followup' ? 'Your last message got no answer. Write a short, friendly follow-up. Do not repeat it. One sentence asking if they still need help.' : 'Reply to the customer\'s last message.',
    channel === 'email' ? 'Write a short plain-text email body of 2 to 6 sentences. Sign off with the name above. No subject line.' : 'Write 1 to 3 short sentences, under 300 characters. No emoji. No signature.',
    'Use only facts in the instructions, the knowledge passages, the open times and the conversation. If you do not know, say a team member will follow up. Never make up a price, a date, a phone number, a web address, a warranty or availability.',
    'If the customer asks whether they are talking to a person, say you are the business\'s virtual assistant.',
    'If a reply is not needed (for example the customer only said thanks), answer exactly NO_REPLY.',
    bot.instructions ? `Owner instructions:\n${bot.instructions}` : '',
  ].filter(Boolean);
  const convo = messages.map((m) => `${m.direction === 'inbound' ? 'Customer' : who}: ${String(m.body).slice(0, 700)}`).join('\n');
  const parts = [
    `Customer: ${contactName || 'unknown'}`,
    hits.length ? `Knowledge passages:\n${kb.contextBlock(hits)}` : 'Knowledge passages: none found for this message.',
    slots.length ? `Open times you may offer (only these):\n${slots.map((s) => `- ${s}`).join('\n')}\nBooking link: ${bookingLink}` : (bookingLink ? `Booking link: ${bookingLink}` : ''),
    `Conversation so far:\n${convo}`,
  ].filter(Boolean);
  return { system: rules.join('\n'), user: parts.join('\n\n') };
}

async function openSlots(scope, calendarId) {
  if (!calendarId) return { slots: [], link: '' };
  const cal = await one('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [calendarId, scope.workspaceId, scope.projectId]);
  if (!cal) return { slots: [], link: '' };
  const { availability } = await import('../crm/calendar.js');
  const link = `${config.appUrl}/b/${cal.token}`;
  const slots = [];
  for (let d = 0; d < 4 && slots.length < 3; d++) {
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: cal.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + d * 86400000));
    try { const a = await availability(cal, date); for (const it of a.items.slice(0, 2)) if (slots.length < 3) slots.push(`${date} ${it.label}`); } catch { /* a calendar problem never stops a reply */ }
  }
  return { slots, link };
}

const cutSms = (t) => { const s = String(t).trim(); if (s.length <= 480) return s; const cut = s.slice(0, 480); const i = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? ')); return i > 120 ? cut.slice(0, i + 1) : cut; };
const clean = (t) => String(t).replace(/^["'`]+|["'`]+$/g, '').trim();

async function pauseWithTask(scope, conv, contact, reason) {
  await upsertThread(scope, conv.id, { paused: 1, reason });
  await createTaskTx(scope, { contact_id: contact.id, title: `AI paused: ${reason}`.slice(0, 160), due_date: new Date().toISOString().slice(0, 10) }).catch(() => {});
}

/**
 * handleConversation(scope, conversationId, { kind, now }) -> { handled, status?, skipped?, suggestion_id?, message_id? }
 * Answers the thread's newest inbound message once (kind 'reply'), or sends one follow-up (kind 'followup').
 */
export async function handleConversation(scope, conversationId, { kind = 'reply', now = Date.now() } = {}) {
  const bot = await getBot(scope);
  if (!bot.enabled) return { handled: false, skipped: 'The bot is off' };
  const conv = await one('SELECT * FROM crm_conversations WHERE id=? AND workspace_id=? AND project_id=?', [idOf(conversationId, 'Conversation'), scope.workspaceId, scope.projectId]);
  if (!conv) fail(404, 'Conversation not found');
  if (!bot.channels.includes(conv.channel)) return { handled: false, skipped: `The bot does not answer ${conv.channel}` };
  if (conv.status !== 'open') return { handled: false, skipped: 'The conversation is closed' };
  const thread = await one('SELECT * FROM crm_ai_threads WHERE conversation_id=? AND workspace_id=? AND project_id=?', [conv.id, scope.workspaceId, scope.projectId]);
  if (thread && Number(thread.paused)) return { handled: false, skipped: `Paused: ${thread.paused_reason || 'by a person'}` };
  const last = await one("SELECT * FROM crm_messages WHERE conversation_id=? AND workspace_id=? AND direction IN ('inbound','outbound') AND status<>'discarded' ORDER BY id DESC LIMIT 1", [conv.id, scope.workspaceId]);
  if (!last) return { handled: false, skipped: 'No messages' };
  // W10.4: a reply recorded through the API (source_type 'api') is a record, not a customer message the bot answers.
  if (last.source_type === 'api') return { handled: false, skipped: 'The last message was recorded through the API' };
  if (kind === 'reply') {
    if (last.direction !== 'inbound') return { handled: false, skipped: 'A person or the bot already answered the last message' };
    if (last.id <= Number(thread?.last_inbound_id || 0)) return { handled: false, skipped: 'Already handled' };
    if (now - new Date(last.created_at).getTime() > FRESH_HOURS * 3600000) { await upsertThread(scope, conv.id, { lastInbound: last.id }); return { handled: false, skipped: `Older than ${FRESH_HOURS} hours` }; }
  } else {
    if (last.direction !== 'outbound' || last.status !== 'sent') return { handled: false, skipped: 'The last message is not a sent bot message' };
    const own = await one("SELECT id FROM crm_ai_suggestions WHERE draft_message_id=? AND workspace_id=? AND project_id=? AND status='sent'", [last.id, scope.workspaceId, scope.projectId]);
    if (!own) return { handled: false, skipped: 'The last message was not from the bot' };
    if (Number(thread?.followups || 0) >= bot.max_followups) return { handled: false, skipped: 'Follow-up limit reached' };
    if (!bot.followup_hours || now - new Date(last.sent_at || last.created_at).getTime() < bot.followup_hours * 3600000) return { handled: false, skipped: 'Not yet time to follow up' };
  }
  // Claim: one row per (conversation, message, kind). A second run of the same message stops here.
  const claim = await q("INSERT IGNORE INTO crm_ai_suggestions (workspace_id, project_id, conversation_id, inbound_message_id, kind, mode, body, status) VALUES (?,?,?,?,?,?,'','pending')", [scope.workspaceId, scope.projectId, conv.id, last.id, kind, bot.mode]);
  if (!claim.affectedRows) return { handled: false, skipped: 'Already handled' };
  const sid = claim.insertId;
  const finish = async (status, reason = '', extra = {}) => {
    await q('UPDATE crm_ai_suggestions SET status=?, reason=?, body=COALESCE(?, body), draft_message_id=COALESCE(?, draft_message_id), sources=COALESCE(?, sources), input_tokens=COALESCE(?, input_tokens), output_tokens=COALESCE(?, output_tokens) WHERE id=? AND workspace_id=?',
      [status, String(reason).slice(0, 200), extra.body ?? null, extra.draft ?? null, extra.sources ?? null, extra.input ?? null, extra.output ?? null, sid, scope.workspaceId]);
    return { handled: true, status, reason, suggestion_id: sid, message_id: extra.draft ?? null };
  };
  if (kind === 'reply') await upsertThread(scope, conv.id, { lastInbound: last.id, resetFollowups: true });
  const contact = await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [conv.contact_id, scope.workspaceId, scope.projectId]);
  if (!contact) return finish('dismissed', 'Contact not found');
  if (kind === 'reply') {
    const h = handoffReason(last.body, bot.handoff_words);
    if (h) { await pauseWithTask(scope, conv, contact, h.kind === 'stop' ? `customer wrote "${h.word}"` : `hand-off word "${h.word}"`); return finish('dismissed', h.kind === 'stop' ? `Customer asked to stop ("${h.word}"); bot paused` : `Hand-off ("${h.word}"); bot paused and a task was opened`); }
    if (bot.mode === 'auto' && Number(thread?.replies || 0) >= bot.max_auto_per_thread) { await pauseWithTask(scope, conv, contact, `reply limit of ${bot.max_auto_per_thread} reached`); return finish('dismissed', 'Reply limit reached; bot paused and a task was opened'); }
  }
  try {
    const business = (await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))?.name || '';
    const recent = (await q("SELECT direction, body, subject FROM crm_messages WHERE conversation_id=? AND workspace_id=? AND direction IN ('inbound','outbound') AND status NOT IN ('discarded','draft','blocked') ORDER BY id DESC LIMIT 8", [conv.id, scope.workspaceId])).reverse();
    const query = kind === 'followup' ? '' : [...recent.filter((m) => m.direction === 'inbound').slice(-2).map((m) => m.body)].join(' ');
    const found = bot.use_kb && query ? await kb.search(scope, query, { limit: 4, origin: 'bot' }) : { hits: [], gap: false };
    const cal = bot.booking ? await openSlots(scope, bot.calendar_id) : { slots: [], link: '' };
    const { system, user } = buildPrompt({ bot, business, contactName: contact.name, channel: conv.channel, kind, messages: recent, hits: found.hits, slots: cal.slots, bookingLink: cal.link });
    const out = await runLlm(scope, { feature: 'conversation', system, user, maxTokens: conv.channel === 'email' ? 450 : 200, brandFacing: true, ref: `conv:${conv.id}` });
    const meta = { input: out.usage.input, output: out.usage.output, sources: found.hits.map((h) => h.source_id).join(',').slice(0, 200) };
    let body = clean(out.text);
    if (!body || /^\[?NO_REPLY\]?\.?$/i.test(body)) return finish('dismissed', 'The model chose not to reply', meta);
    if (conv.channel === 'sms') body = cutSms(body);
    if (out.held.length) return finish('held', `Held by the brand check (${out.held.map((x) => x.kind).join(', ')})`, { ...meta, body: '' });
    const allowed = [bot.instructions, kb.contextBlock(found.hits), recent.map((m) => m.body).join('\n'), cal.link, cal.slots.join('\n'), contact.name, business].join('\n');
    const bad = unsupportedClaims(body, allowed);
    if (bad.length) return finish('held', `Held: it mentions a ${bad[0].kind} that is not in your instructions or knowledge base (${bad[0].text})`, { ...meta, body });
    const subjectBase = [...recent].reverse().find((m) => m.direction === 'inbound' && m.subject)?.subject || '';
    const subject = conv.channel === 'email' ? (subjectBase ? (/^re:/i.test(subjectBase) ? subjectBase : `Re: ${subjectBase}`) : 'Following up').slice(0, 200) : '';
    const draft = await messaging.saveDraft(scope, { conversation_id: conv.id, body, subject });
    await upsertThread(scope, conv.id, { replyInc: kind === 'reply' && bot.mode === 'auto' ? 1 : 0, followupInc: kind === 'followup' ? 1 : 0, touchAi: true });
    if (bot.mode !== 'auto') return finish('pending', 'Saved as a draft for a person to review and send', { ...meta, body, draft: draft.id });
    // Auto mode: the one way out is the normal send request. Its answer decides the status.
    const sent = await messaging.requestSend(scope, { message_id: draft.id, automated: true });
    const wentOut = sent.sent === true || ['sent', 'sending', 'queued'].includes(sent.status);
    return finish(wentOut ? 'sent' : 'blocked', wentOut ? (sent.reason || '') : (sent.reason || 'Not sent'), { ...meta, body, draft: draft.id });
  } catch (e) {
    if ([402, 409, 503].includes(e.statusCode) && e.crm) { await q('DELETE FROM crm_ai_suggestions WHERE id=? AND workspace_id=? AND status=\'pending\'', [sid, scope.workspaceId]); if (kind === 'reply') await q('UPDATE crm_ai_threads SET last_inbound_id=LEAST(last_inbound_id, ?) WHERE conversation_id=? AND workspace_id=?', [Number(last.id) - 1, conv.id, scope.workspaceId]); throw e; }
    await finish('failed', e.message || 'Failed');
    return { handled: true, status: 'failed', reason: e.message, suggestion_id: sid };
  }
}

// ---------- the background pass ----------
const LATEST = "(SELECT MAX(m2.id) FROM crm_messages m2 WHERE m2.conversation_id=v.id AND m2.workspace_id=v.workspace_id AND m2.direction IN ('inbound','outbound') AND m2.status<>'discarded')";
export async function candidates(bot, { now = Date.now(), limit = 10 } = {}) {
  const channels = Array.isArray(bot.channels) ? bot.channels.join(',') : String(bot.channels || '');
  const from = new Date(now - FRESH_HOURS * 3600000);
  const replies = await q(`SELECT v.id FROM crm_conversations v JOIN crm_messages m ON m.id=${LATEST} AND m.workspace_id=v.workspace_id
    LEFT JOIN crm_ai_threads t ON t.conversation_id=v.id AND t.workspace_id=v.workspace_id
    WHERE v.workspace_id=? AND v.project_id=? AND v.status='open' AND FIND_IN_SET(v.channel, ?)>0 AND m.direction='inbound' AND COALESCE(m.source_type,'')<>'api' AND m.created_at>=? AND m.id>COALESCE(t.last_inbound_id,0) AND COALESCE(t.paused,0)=0
    ORDER BY m.id LIMIT ${Number(limit) | 0}`, [bot.workspace_id, bot.project_id, channels, from]);
  let followups = [];
  if (Number(bot.followup_hours) > 0) {
    followups = await q(`SELECT v.id FROM crm_conversations v JOIN crm_messages m ON m.id=${LATEST} AND m.workspace_id=v.workspace_id
      JOIN crm_ai_suggestions s ON s.draft_message_id=m.id AND s.workspace_id=v.workspace_id AND s.status='sent'
      LEFT JOIN crm_ai_threads t ON t.conversation_id=v.id AND t.workspace_id=v.workspace_id
      WHERE v.workspace_id=? AND v.project_id=? AND v.status='open' AND FIND_IN_SET(v.channel, ?)>0 AND m.direction='outbound' AND m.status='sent' AND COALESCE(m.sent_at, m.created_at)<=?
        AND COALESCE(t.paused,0)=0 AND COALESCE(t.followups,0)<? ORDER BY m.id LIMIT ${Number(limit) | 0}`,
    [bot.workspace_id, bot.project_id, channels, new Date(now - Number(bot.followup_hours) * 3600000), Number(bot.max_followups)]);
  }
  return { replies: replies.map((r) => r.id), followups: followups.map((r) => r.id) };
}
export async function botPass({ now = Date.now(), log = () => {}, limit = 10 } = {}) {
  const bots = await q("SELECT b.* FROM crm_ai_bots b JOIN crm_ai_settings s ON s.workspace_id=b.workspace_id WHERE b.enabled=1 AND s.enabled=1 ORDER BY b.id LIMIT 500", []);
  const total = { bots: bots.length, replies: 0, followups: 0, errors: 0 };
  for (const b of bots) {
    const bot = { ...b, channels: csv(b.channels) };
    const scope = { workspaceId: b.workspace_id, projectId: b.project_id, userId: null };
    try {
      const c = await candidates(bot, { now, limit });
      for (const id of c.replies) { const r = await handleConversation(scope, id, { kind: 'reply', now }); if (r.handled) total.replies++; }
      for (const id of c.followups) { const r = await handleConversation(scope, id, { kind: 'followup', now }); if (r.handled) total.followups++; }
    } catch (e) { total.errors++; log('error', `ai bot ${b.id}: ${e.message}`); }
  }
  return total;
}
export async function ensureTickJob() {
  try { return await enqueue(TICK_JOB, { key: TICK_JOB }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
