// Website live chat (GHL parity lane 2, GHL-033/034). Native: a script the site owner pastes, a public POST that
// lands the visitor's message in the inbox as a conversation on the "chat" channel, and a poll that shows staff
// replies back in the widget. No paid provider, no WebSocket server: the widget polls while it is open.
//
// A visitor is anonymous. The browser holds a random visitor_token (made by the server) and sends it in a POST body,
// never in a URL. Each visitor gets their OWN contact and conversation, so typing someone else's email can never
// show them another person's thread. Public input is validated in chat-rules.js.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { consumeRateLimit } from '../security.js';
import { tx, fail, str, idOf, activity, createContact } from './store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';
import { emitEvent } from './events.js';
import { earn } from './engagement.js'; // wave 2 lane 9: engagement points
import { touch, notifyReceived } from './messaging.js';
import { cleanSettings, parseSettings, presetValues, flagReason, EVENT_KINDS, MAX_FLAGGED_PER_WIDGET } from './chat-rules-w21.js'; // W2.1
import { flaggedRows, markFlagged } from './inbox-w21.js';
import * as files from '../field/files.js';
import { cleanPageRules, chatFileError, chatFileName, MAX_FILES_PER_VISITOR, WIDGET_DAILY_FILES, WIDGET_DAILY_BYTES } from './email-rules-w22.js'; // W2.2
import { TOKEN_RE, cleanMessage, cleanName, cleanEmail, cleanPhone, cleanPage, cleanColor, cleanGreeting, parseOrigins, originAllowed, cleanMode, cleanPosition, cleanLabel, cleanExtra, parseExtra } from './chat-rules.js';

export const MAX_WIDGETS_PER_PROJECT = 5;
// W2.2 D-A2-081: the pages a widget is for live beside the other settings in the same JSON column, under w22. No pages = the site-wide widget.
export function parsePages(extraJson) { try { const o = JSON.parse(extraJson || '{}'); const r = cleanPageRules(o?.w22?.pages || []); return r.value || []; } catch { return []; } }
export const MAX_VISITOR_MESSAGES = 300;
const flag = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);

export const inlineSnippetFor = (token) => '<div data-rh-chat-inline style="height:440px"></div>\n<script async src="' + String(config.appUrl || '').replace(/\/+$/, '') + '/wc/' + token + '/widget.js?inline=1"></script>';
export const snippetFor = (token) => `<script async src="${String(config.appUrl || '').replace(/\/+$/, '')}/wc/${token}/widget.js"></script>`;

// ---------- staff side (signed in, workspace + project scoped) ----------
export async function listWidgets(scope) {
  const rows = await q('SELECT * FROM crm_chat_widgets WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 20', [scope.workspaceId, scope.projectId]);
  return rows.map((w) => ({ ...w, enabled: !!w.enabled, snippet: snippetFor(w.token), inline_snippet: inlineSnippetFor(w.token), extra: parseExtra(w.extra), w21: parseSettings(w.extra), pages: parsePages(w.extra) }));
}
export async function saveWidget(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Widget name' });
  const g = cleanGreeting(input.greeting ?? 'Hi! How can we help?'); if (g.error) fail(400, g.error);
  const c = cleanColor(input.color ?? '#1f6feb'); if (c.error) fail(400, c.error);
  const o = parseOrigins(input.allowed_origins); if (o.error) fail(400, o.error);
  const mode = cleanMode(input.mode); if (mode.error) fail(400, mode.error);
  const pos = cleanPosition(input.position); if (pos.error) fail(400, pos.error);
  const lab = cleanLabel(input.label); if (lab.error) fail(400, lab.error);
  const ex = cleanExtra({ booking_url: input.booking_url, phone: input.call_phone, note: input.note }); if (ex.error) fail(400, ex.error);
  // W2.1: office hours, launcher links, pre-chat fields, sound and GA4 live beside the three older keys in the same JSON column. An edit that
  // sends none of them keeps what is stored.
  let w21 = null;
  if (SETTING_KEYS.some((k) => input[k] !== undefined) || input.settings_form) { w21 = cleanSettings(input); if (w21.error) fail(400, w21.error); }
  const pagesIn = input.pages === undefined ? null : cleanPageRules(input.pages); if (pagesIn?.error) fail(400, pagesIn.error);
  // A checkbox that is off sends nothing, so on an edit "missing" means off. A new widget starts on.
  const enabled = input.widget_id ? (flag(input.enabled) ? 1 : 0) : (input.enabled === undefined ? 1 : (flag(input.enabled) ? 1 : 0));
  return tx(async (db) => {
    if (w21 && w21.value.fields.length) { // the pre-chat fields must be this project's own text-like contact fields
      const have = await widgetFieldDefs({ workspace_id: scope.workspaceId, project_id: scope.projectId }, w21.value.fields);
      if (have.length !== w21.value.fields.length) fail(400, 'A custom field you chose is missing, archived, or not a plain text, number, email, link or date field');
    }
    if (input.widget_id) {
      const w = await db.get('SELECT id FROM crm_chat_widgets WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.widget_id, 'Widget'), scope.workspaceId, scope.projectId]);
      if (!w) fail(404, 'Widget not found');
      const stored = (await db.get('SELECT extra FROM crm_chat_widgets WHERE id=? AND workspace_id=?', [w.id, scope.workspaceId]))?.extra;
      const keep = parseSettings(stored);
      const extra = JSON.stringify({ ...ex.value, w21: w21 ? w21.value : keep, w22: { pages: pagesIn ? pagesIn.value : parsePages(stored) } });
      await db.run('UPDATE crm_chat_widgets SET name=?, greeting=?, color=?, allowed_origins=?, enabled=?, mode=?, position=?, label=?, extra=? WHERE id=? AND workspace_id=?', [name, g.value, c.value, o.value.join(','), enabled, mode.value, pos.value, lab.value, extra, w.id, scope.workspaceId]);
      await activity(db, scope, 'chat_widget.updated', w.id, name);
      return { id: w.id };
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_chat_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= MAX_WIDGETS_PER_PROJECT) fail(400, `Use up to ${MAX_WIDGETS_PER_PROJECT} chat widgets per project`);
    const token = crypto.randomBytes(16).toString('hex');
    const extra = JSON.stringify({ ...ex.value, w21: w21 ? w21.value : parseSettings('{}'), w22: { pages: pagesIn ? pagesIn.value : [] } });
    const r = await db.run('INSERT INTO crm_chat_widgets (workspace_id, project_id, token, name, enabled, allowed_origins, greeting, color, created_by, mode, position, label, extra) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, token, name, enabled, o.value.join(','), g.value, c.value, scope.userId ?? null, mode.value, pos.value, lab.value, extra]);
    await activity(db, scope, 'chat_widget.created', r.insertId, name);
    return { id: r.insertId, token };
  });
}

const SETTING_KEYS = ['office_on', 'office_tz', 'offline_message', 'intro', 'thanks', 'sms_phone', 'facebook_url', 'instagram_url', 'whatsapp_phone', 'form_fields', 'sound', 'ga4', 'office_mon', 'office_tue', 'office_wed', 'office_thu', 'office_fri', 'office_sat', 'office_sun'];
// W2.1 GHL-32: a ready-made look becomes an ordinary widget the owner can edit.
export async function createFromPreset(scope, input) {
  const p = presetValues(String(input.preset || ''));
  if (p.error) fail(400, p.error);
  return saveWidget(scope, { name: str(input.name || p.value.name, { max: 80, min: 1, label: 'Widget name' }), greeting: p.value.greeting, color: p.value.color, mode: p.value.mode, position: p.value.position, label: p.value.label });
}

// ---------- public side (no session; the widget token is the key) ----------
export async function widgetByToken(token) {
  if (!TOKEN_RE.test(String(token || ''))) return null;
  const w = await one('SELECT * FROM crm_chat_widgets WHERE token=?', [token]);
  return w && w.enabled ? w : null;
}

const ownerScope = (w) => ({ workspaceId: w.workspace_id, projectId: w.project_id, userId: null });
const FIELD_TYPES = ['text', 'textarea', 'number', 'email', 'url', 'date'];
const FIELD_VALUE = new RegExp('[\u0000-\u001f\u007f<>]', 'g');

// The labels of the custom fields a widget asks for in its pre-chat form (W2.1 D-A2-076). Archived or unsupported fields drop out.
export async function widgetFieldDefs(w, keys = null) {
  const want = keys || parseSettings(w.extra).fields;
  if (!want.length) return [];
  return q(`SELECT id, field_key AS \`key\`, label, field_type AS type FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='contact' AND archived_at IS NULL AND field_type IN (${FIELD_TYPES.map(() => '?').join(',')}) AND field_key IN (${want.map(() => '?').join(',')}) ORDER BY position, id`,
    [w.workspace_id, w.project_id, ...FIELD_TYPES, ...want]);
}
// {key: value} from a stranger -> only the keys the widget asks for, short plain text.
function cleanAnswers(raw, allowed) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of allowed) { const v = raw[k]; if (typeof v === 'string' || typeof v === 'number') { const s = String(v).replace(FIELD_VALUE, ' ').replace(/\s+/g, ' ').trim().slice(0, 200); if (s) out[k] = s; } }
  return out;
}

// A message held for review (honeypot filled, several links, or a surge). The visitor sees the same "ok" a delivered message gets.
async function hold(w, reason, c) {
  const n = Number((await one("SELECT COUNT(*) AS n FROM crm_chat_flagged WHERE widget_id=? AND workspace_id=? AND status='pending'", [w.id, w.workspace_id])).n);
  if (n >= MAX_FLAGGED_PER_WIDGET) return { status: 429, body: { error: 'rate_limited', message: 'Too many chats right now. Please try again later.' } };
  await q('INSERT INTO crm_chat_flagged (workspace_id, project_id, widget_id, reason, name, email, phone, body, page, fields) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [w.workspace_id, w.project_id, w.id, reason, c.name, c.email, c.phone, c.body, c.page, JSON.stringify(c.fields || {})]);
  return { status: 200, body: { ok: true } };
}

// One visitor message. Returns { status, body }. `origin` is the request's Origin header. surge: the widget's hourly cap was passed.
export async function receiveVisitorMessage(token, origin, input, { ip = '', surge = false } = {}) {
  const w = await widgetByToken(token);
  if (!w) return { status: 404, body: { error: 'not_found' } };
  if (!originAllowed(w.allowed_origins, origin)) return { status: 403, body: { error: 'origin_not_allowed' } };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { status: 400, body: { error: 'Send a JSON object' } };
  const honeypot = typeof input.website === 'string' && input.website.trim() !== '';
  const msg = cleanMessage(input.body); if (msg.error) return honeypot ? { status: 200, body: { ok: true } } : { status: 400, body: { error: msg.error } };
  const name = cleanName(input.name); if (name.error) return { status: 400, body: { error: name.error } };
  const email = cleanEmail(input.email); if (email.error) return { status: 400, body: { error: email.error } };
  const classified = classifyEmail(email.value || input.email);
  const emailValue = classified.email || '';
  const phone = cleanPhone(input.phone); if (phone.error) return { status: 400, body: { error: phone.error } };
  if (w.mode === 'email_sms' && !emailValue && !phone.value && !isPlaceholderReason(classified.reason)) return { status: 400, body: { error: 'Add an email or a phone number so we can reply' } };
  const settings = parseSettings(w.extra);
  const clean = { body: msg.value, name: name.value, email: emailValue, phone: phone.value, page: cleanPage(input.page), fields: cleanAnswers(input.fields, settings.fields), visitor: typeof input.visitor === 'string' ? input.visitor : '', form: input.form === true, emailClassified: classified, emailRaw: input.email };
  // W2.1 D-A2-077: a likely bot or a surge is held for a person to review instead of dropped.
  const why = flagReason(clean.body, { honeypot }) || (surge ? 'surge' : '');
  if (why) return hold(w, why, clean);
  return acceptVisitorMessage(w, clean, { ip });
}

// Delivers an already-cleaned visitor message into the inbox (also used when staff release a held one: ip '' skips the new-visitor cap).
export async function acceptVisitorMessage(w, c, { ip = '' } = {}) {
  const scope = ownerScope(w);
  const settings = parseSettings(w.extra);
  return tx(async (db) => {
    let v = null;
    if (TOKEN_RE.test(c.visitor || '')) v = await db.get('SELECT * FROM crm_chat_visitors WHERE visitor_token=? AND widget_id=? AND workspace_id=? FOR UPDATE', [c.visitor, w.id, w.workspace_id]);
    if (v && v.message_count >= MAX_VISITOR_MESSAGES) return { status: 429, body: { error: 'chat_limit', message: 'This chat has reached its message limit. Please call us instead.' } };
    let conv = null;
    if (v?.conversation_id) conv = await db.get('SELECT * FROM crm_conversations WHERE id=? AND workspace_id=? AND project_id=?', [v.conversation_id, w.workspace_id, w.project_id]);
    if (!v) {
      // Only a stranger with no valid session of ours reaches here, so this is the cap on how many contacts one address can start.
      if (ip && !await consumeRateLimit(`wc-new-ip:${ip}`, { limit: 10, seconds: 3600 })) return { status: 429, body: { error: 'rate_limited', message: 'Too many new chats from this address. Please try again later.' } };
      const visitorToken = crypto.randomBytes(16).toString('hex');
      const r = await db.run('INSERT INTO crm_chat_visitors (workspace_id, project_id, widget_id, visitor_token) VALUES (?,?,?,?)', [w.workspace_id, w.project_id, w.id, visitorToken]);
      v = { id: r.insertId, visitor_token: visitorToken, message_count: 0, contact_id: null };
    }
    if (!conv) {
      // A fresh contact for this visitor. If the email already belongs to a contact, do not attach to that person's
      // thread (the visitor is unproven): keep the email as a staff-only note so someone can merge them.
      let useEmail = c.email; let note = '';
      if (useEmail && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=?', [w.project_id, w.workspace_id, useEmail])) { note = `The visitor gave ${useEmail}, which matches an existing contact. Not merged automatically.`; useEmail = ''; }
      const contact = await createContact(db, scope, { name: c.name || 'Website visitor', email: useEmail, phone: c.phone, source: 'website_chat' });
      if (isPlaceholderReason(c.emailClassified?.reason)) await recordPlaceholderIfNeeded(db, scope, contact.id, c.emailClassified, c.emailRaw);
      const ins = await db.run("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'chat')", [w.workspace_id, w.project_id, contact.id]);
      conv = await db.get('SELECT * FROM crm_conversations WHERE id=? AND workspace_id=?', [ins.insertId, w.workspace_id]);
      await db.run('UPDATE crm_chat_visitors SET contact_id=?, conversation_id=? WHERE id=? AND workspace_id=?', [contact.id, conv.id, v.id, w.workspace_id]);
      await activity(db, scope, 'conversation.opened', conv.id, `chat: ${contact.name}`);
      const answers = Object.entries(c.fields || {});
      if (answers.length) { // the pre-chat custom fields land on the new contact
        const defs = await widgetFieldDefs(w, settings.fields);
        for (const [k, val] of answers) {
          const d = defs.find((x) => x.key === k);
          if (d) await db.run('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value_text=VALUES(value_text)', [d.id, contact.id, w.workspace_id, w.project_id, val]);
        }
      }
      for (const text of [c.page ? `Started chat on ${c.page}` : '', note]) {
        if (text) await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, source_type, source_name) VALUES (?,?,?,'chat','note',?,'note','widget',?)", [w.workspace_id, w.project_id, conv.id, text, w.name]);
      }
    }
    const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, source_type, source_name) VALUES (?,?,?,'chat','inbound',?,'received','widget',?)", [w.workspace_id, w.project_id, conv.id, c.body, w.name]);
    await db.run('UPDATE crm_conversations SET deleted_at=NULL WHERE id=? AND workspace_id=?', [conv.id, w.workspace_id]); // a new message brings a deleted thread back
    await touch(db, conv, m.insertId, c.body);
    await db.run('UPDATE crm_chat_visitors SET message_count=message_count+1, last_seen_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [v.id, w.workspace_id]);
    if (c.form) await db.run("INSERT INTO crm_chat_events (workspace_id, project_id, widget_id, kind) VALUES (?,?,?,'form')", [w.workspace_id, w.project_id, w.id]);
    await activity(db, scope, 'message.received', m.insertId, 'chat message from the website widget');
    await emitEvent(db, scope, 'customer_replied', conv.contact_id, { channel: 'chat', conversation_id: conv.id, body: String(c.body || '').slice(0, 500) });
    await earn(db, scope, conv.contact_id, 'reply');
    await notifyReceived(db, scope, conv, c.body);
    return { status: 200, body: { ok: true, visitor: v.visitor_token, message: { id: Number(m.insertId) } } };
  });
}

// A widget moment the owner wants counted: the page loaded the widget, or the visitor opened it (Insights tab).
export async function recordWidgetEvent(token, origin, kind) {
  const w = await widgetByToken(token);
  if (!w) return { status: 404, body: { error: 'not_found' } };
  if (!originAllowed(w.allowed_origins, origin)) return { status: 403, body: { error: 'origin_not_allowed' } };
  if (!EVENT_KINDS.includes(kind)) return { status: 400, body: { error: 'bad_event' } };
  await q('INSERT INTO crm_chat_events (workspace_id, project_id, widget_id, kind) VALUES (?,?,?,?)', [w.workspace_id, w.project_id, w.id, kind]);
  return { status: 200, body: { ok: true } };
}

// Staff release or dismiss held messages (owner/admin). Release delivers each one as an ordinary visitor message.
export async function releaseFlagged(scope, input) {
  const rows = await flaggedRows(scope, input);
  let released = 0; const done = [];
  for (const r of rows) {
    const w = await one('SELECT * FROM crm_chat_widgets WHERE id=? AND workspace_id=? AND project_id=?', [r.widget_id, scope.workspaceId, scope.projectId]);
    if (!w) continue;
    let fields = {}; try { fields = JSON.parse(r.fields || '{}'); } catch { fields = {}; }
    const out = await acceptVisitorMessage(w, { body: r.body, name: r.name, email: r.email, phone: r.phone, page: r.page, fields, visitor: '', form: false }, { ip: '' });
    if (out.status === 200) { released += 1; done.push(Number(r.id)); }
  }
  await markFlagged(scope, done, 'released');
  return { released, held_still: rows.length - released };
}
export async function dismissFlagged(scope, input) {
  const rows = await flaggedRows(scope, input);
  await markFlagged(scope, rows.map((r) => Number(r.id)), 'dismissed');
  return { dismissed: rows.length };
}

// What the widget shows: the visitor's own lines and the replies staff actually sent. Notes and drafts never leave.
export async function pollVisitor(token, origin, input) {
  const w = await widgetByToken(token);
  if (!w) return { status: 404, body: { error: 'not_found' } };
  if (!originAllowed(w.allowed_origins, origin)) return { status: 403, body: { error: 'origin_not_allowed' } };
  const visitor = input && typeof input.visitor === 'string' ? input.visitor : '';
  if (!TOKEN_RE.test(visitor)) return { status: 200, body: { messages: [] } };
  const v = await one('SELECT * FROM crm_chat_visitors WHERE visitor_token=? AND widget_id=? AND workspace_id=?', [visitor, w.id, w.workspace_id]);
  if (!v || !v.conversation_id) return { status: 200, body: { messages: [] } };
  const after = Math.max(0, Number.parseInt(input.after, 10) || 0);
  const rows = await q(`SELECT id, direction, body, created_at FROM crm_messages WHERE workspace_id=? AND conversation_id=? AND id>?
    AND ((direction='inbound' AND status='received') OR (direction='outbound' AND status='sent')) ORDER BY id LIMIT 100`, [w.workspace_id, v.conversation_id, after]);
  await q('UPDATE crm_chat_visitors SET last_seen_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [v.id, w.workspace_id]);
  return { status: 200, body: { messages: rows.map((r) => ({ id: Number(r.id), from: r.direction === 'inbound' ? 'visitor' : 'team', body: r.body, at: new Date(r.created_at).toISOString() })) } };
}

// ---------- W2.2 D-A2-078: a visitor sends a picture, a document or a voice note ----------
// One file per request, as the raw bytes (the type in Content-Type, the name in ?name=). Only a visitor who already has a chat can send one
// (the secret travels in the X-RH-Visitor header, never the URL), the type must be on a short list AND match the file's first bytes, up to
// 5 MB, 20 files per chat. The file lands on the visitor's thread as a message staff can open or play; nothing else is stored.
export async function receiveVisitorFile(token, origin, { visitor = '', name = '', contentType = '', buffer = null } = {}, { ip = '' } = {}) {
  const w = await widgetByToken(token);
  if (!w) return { status: 404, body: { error: 'not_found' } };
  if (!originAllowed(w.allowed_origins, origin)) return { status: 403, body: { error: 'origin_not_allowed' } };
  if (!TOKEN_RE.test(String(visitor))) return { status: 400, body: { error: 'Send a message first, then attach the file.' } };
  const v = await one('SELECT * FROM crm_chat_visitors WHERE visitor_token=? AND widget_id=? AND workspace_id=?', [visitor, w.id, w.workspace_id]);
  if (!v || !v.conversation_id) return { status: 400, body: { error: 'Send a message first, then attach the file.' } };
  const ok = chatFileError(contentType, buffer, { voiceOn: !!config.crm?.chatWidgetVoice });
  if (ok.error) return { status: 400, body: { error: ok.error } };
  const have = Number((await one("SELECT COUNT(*) AS n FROM crm_message_files f JOIN crm_messages m ON m.id=f.message_id AND m.workspace_id=f.workspace_id WHERE m.conversation_id=? AND f.workspace_id=? AND m.direction='inbound'", [v.conversation_id, w.workspace_id])).n);
  if (have >= MAX_FILES_PER_VISITOR) return { status: 429, body: { error: 'file_limit', message: 'This chat has reached its file limit. Please call us instead.' } };
  const day = await one("SELECT COUNT(*) AS n, COALESCE(SUM(f.size_bytes),0) AS bytes FROM crm_message_files f JOIN crm_messages m ON m.id=f.message_id AND m.workspace_id=f.workspace_id JOIN crm_chat_visitors cv ON cv.conversation_id=m.conversation_id AND cv.workspace_id=f.workspace_id WHERE cv.widget_id=? AND f.workspace_id=? AND m.direction='inbound' AND f.created_at>=?", [w.id, w.workspace_id, new Date(Date.now() - 86400000).toISOString().slice(0, 19).replace('T', ' ')]);
  if (Number(day.n) >= WIDGET_DAILY_FILES || Number(day.bytes) + buffer.length > WIDGET_DAILY_BYTES) return { status: 429, body: { error: 'daily_limit', message: 'This chat cannot take more files today. Please call us instead.' } };
  const fileName = chatFileName(name, ok.value.ext, ok.value.kind);
  const scope = ownerScope(w);
  const put = await files.putBytes(scope, buffer);
  const label = ok.value.kind === 'voice' ? 'Voice note' : `${ok.value.kind === 'image' ? 'Picture' : 'File'}: ${fileName}`;
  const out = await acceptVisitorMessage(w, { body: label, name: '', email: '', phone: '', page: '', fields: {}, visitor, form: false }, { ip });
  if (out.status !== 200) return out;
  await q("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel, created_by) VALUES (?,?,?,?,?,?,?,'ready','chat',NULL)",
    [w.workspace_id, w.project_id, out.body.message.id, fileName, ok.value.mime, put.size_bytes, put.storage_key]);
  return { status: 200, body: { ok: true, visitor: out.body.visitor, message: { id: out.body.message.id }, label } };
}
// The page rules of every enabled widget in the project, for the script's choice of which one shows on this page.
export async function routesFor(w) {
  const rows = await q('SELECT token, extra FROM crm_chat_widgets WHERE workspace_id=? AND project_id=? AND enabled=1 ORDER BY id LIMIT 20', [w.workspace_id, w.project_id]);
  return rows.map((r) => ({ token: r.token, pages: parsePages(r.extra) }));
}
