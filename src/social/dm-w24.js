// Messenger and Instagram DMs in the inbox, W2.4 (migration 357; GHL-028 pull in and reply, GHL-029 quick replies).
// A DM is a row in crm_messages on the sender's conversation (channel 'fb' or 'ig'), so it shows in the inbox and on the contact. It
// arrives on the signed Meta webhook (/hooks/social/<token>, src/social/hooks.js) and is stored once per message id. A reply goes through
// the Page token already connected for the project. Everything live is behind CRM_SOCIAL_DM=1 (default off); a reply is also held
// unless CRM_SEND_ENABLED=1, and Meta's rule applies: a reply only within 24 hours of the person's last message.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { connectionFor } from '../connections.js';
import { tx, fail, activity, createContact, idOf } from '../crm/store.js';
import { emitEvent } from '../crm/events.js';
import { touch, notifyReceived } from '../crm/messaging.js';
import { conversationFor } from '../crm/phone/messages.js';
import { requireContactOwn, contactOwnSql } from '../field/job-access.js';
import * as D from './dm-rules-w24.js';

export const dmOn = () => !!config.crm?.socialDm;
const GRAPH = 'https://graph.facebook.com/v21.0';
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const NET_OF = { fb: 'facebook', ig: 'instagram' };

/** One inbound DM from the webhook. Idempotent on the message id. Returns 'received' | 'duplicate' | 'ignored'. */
export async function recordInbound(scope, ev, { selfIds = [] } = {}) {
  if (!dmOn()) return 'ignored';
  const channel = D.NETWORKS[ev.network];
  if (!channel || ev.echo || !ev.senderId || [...selfIds, ev.pageId].map(String).includes(ev.senderId)) return 'ignored';
  return tx(async (db) => {
    try { await db.run("INSERT INTO crm_phone_events (workspace_id, event_key, kind) VALUES (?,?,'message')", [scope.workspaceId, `dm:${ev.mid}`.slice(0, 120)]); }
    catch (e) { if (e.errno === 1062) return 'duplicate'; throw e; }
    const link = await db.get('SELECT * FROM crm_social_dm_links WHERE project_id=? AND workspace_id=? AND network=? AND sender_id=?', [scope.projectId, scope.workspaceId, ev.network, ev.senderId]);
    let contact = link ? await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [link.contact_id, scope.workspaceId, scope.projectId]) : null;
    if (!contact) {
      const made = await createContact(db, scope, { name: `${D.CHANNEL_LABEL[channel]} contact`, source: ev.network });
      contact = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [made.id, scope.workspaceId]);
      await db.run('INSERT INTO crm_social_dm_links (workspace_id, project_id, network, sender_id, contact_id) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE contact_id=VALUES(contact_id)', [scope.workspaceId, scope.projectId, ev.network, ev.senderId, contact.id]);
    }
    await db.run('UPDATE crm_social_dm_links SET last_inbound_at=? WHERE project_id=? AND workspace_id=? AND network=? AND sender_id=?', [toMysql(ev.at), scope.projectId, scope.workspaceId, ev.network, ev.senderId]);
    const conv = await conversationFor(db, scope, contact.id, channel);
    const body = D.bodyOf(ev);
    const ins = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, provider_message_id, created_at, source_type, source_name) VALUES (?,?,?,?,'inbound',?,?,'received',?,?,'',?)",
      [scope.workspaceId, scope.projectId, conv.id, channel, ev.senderId, body, ev.mid, toMysql(ev.at), D.CHANNEL_LABEL[channel]]);
    await touch(db, conv, ins.insertId, body);
    await activity(db, scope, 'message.received', ins.insertId, `${D.CHANNEL_LABEL[channel]} message from the contact`);
    await emitEvent(db, scope, 'customer_replied', contact.id, { channel, conversation_id: conv.id, ...(ev.quickPayload ? { button_id: ev.quickPayload, button_title: ev.text } : {}) });
    await notifyReceived(db, scope, conv, body);
    return 'received';
  });
}

// ---------- reading ----------
export async function listThreads(scope) {
  const own = await contactOwnSql(scope, 'c');
  return q(`SELECT v.id, v.channel, v.contact_id, c.name AS contact_name, v.last_preview, v.last_message_at FROM crm_conversations v JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id
    WHERE v.workspace_id=? AND v.project_id=? AND v.channel IN ('fb','ig')${own.sql} ORDER BY v.last_message_at DESC, v.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId, ...own.args]);
}
const linkOf = (scope, contactId, channel) => one('SELECT sender_id, network, last_inbound_at FROM crm_social_dm_links WHERE workspace_id=? AND project_id=? AND contact_id=? AND network=? LIMIT 1', [scope.workspaceId, scope.projectId, contactId, NET_OF[channel]]);
export async function thread(scope, conversationId) {
  const v = await one("SELECT id, channel, contact_id FROM crm_conversations WHERE id=? AND workspace_id=? AND project_id=? AND channel IN ('fb','ig')", [idOf(conversationId, 'Conversation'), scope.workspaceId, scope.projectId]);
  if (!v) fail(404, 'Conversation not found');
  await requireContactOwn(scope, v.contact_id);
  const link = await linkOf(scope, v.contact_id, v.channel);
  const messages = await q("SELECT id, direction, body, status, blocked_reason, delivery_error, created_at FROM crm_messages WHERE conversation_id=? AND workspace_id=? AND direction IN ('inbound','outbound') ORDER BY id DESC LIMIT 100", [v.id, scope.workspaceId]);
  return { id: Number(v.id), channel: v.channel, contact_id: Number(v.contact_id), open: link ? D.withinWindow(link.last_inbound_at) : false, messages: messages.reverse() };
}

// ---------- quick-reply sets (GHL-029) ----------
const ownerOnly = (scope) => { if (!['owner', 'admin'].includes(scope.role)) fail(403, 'Only an owner or admin can change this.'); };
export async function listQuickReplies(scope) {
  const rows = await q('SELECT id, name, prompt, options_json FROM crm_dm_quick_replies WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), name: r.name, prompt: r.prompt, options: (() => { try { return JSON.parse(r.options_json); } catch { return []; } })() }));
}
export async function saveQuickReply(scope, input) {
  ownerOnly(scope);
  const name = String(input.name || '').replace(/\s+/g, ' ').trim().slice(0, D.LIMITS.name);
  const prompt = String(input.prompt || '').trim().slice(0, D.LIMITS.prompt);
  if (!name) fail(400, 'Name this set');
  if (!prompt) fail(400, 'Write the question the buttons answer');
  const o = D.cleanOptions(input.options);
  if (o.error) fail(400, o.error);
  try {
    if (input.quick_reply_id) {
      const r = await q('UPDATE crm_dm_quick_replies SET name=?, prompt=?, options_json=? WHERE id=? AND workspace_id=? AND project_id=?', [name, prompt, JSON.stringify(o.value), idOf(input.quick_reply_id, 'Set'), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Set not found');
      return { id: Number(input.quick_reply_id) };
    }
    const n = Number((await one('SELECT COUNT(*) AS n FROM crm_dm_quick_replies WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 50) fail(400, 'Use up to 50 quick-reply sets');
    const r = await q('INSERT INTO crm_dm_quick_replies (workspace_id, project_id, name, prompt, options_json, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, prompt, JSON.stringify(o.value), scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) { if (e.errno === 1062) fail(409, 'A set with that name already exists'); throw e; }
}
export async function deleteQuickReply(scope, input) {
  ownerOnly(scope);
  const r = await q('DELETE FROM crm_dm_quick_replies WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.quick_reply_id, 'Set'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Set not found');
  return { deleted: true };
}

// ---------- replying ----------
/** The first closed gate, in plain words, or ''. */
export const gate = ({ on = dmOn(), sendEnabled = !!config.crm?.sendEnabled, token = true, open = true } = {}) => {
  if (!on) return 'Messenger and Instagram messages are off on this server (CRM_SOCIAL_DM is not set)';
  if (!sendEnabled) return 'Sending is off (CRM_SEND_ENABLED is not set). The reply is saved as a draft.';
  if (!token) return 'Connect a Facebook Page for this project first';
  if (!open) return "Outside Meta's 24-hour reply window: the person has to message you again first";
  return '';
};
/** Reply on a DM thread, with optional quick-reply buttons (a saved set or lines of text). Held with a plain reason while any gate is closed. */
export async function reply(scope, input, { http = fetch, token = connectionFor('meta')?.token } = {}) {
  const t = await thread(scope, input.conversation_id);
  const link = await linkOf(scope, t.contact_id, t.channel);
  if (!link) fail(400, 'This contact has no Messenger or Instagram sender on file');
  let options = []; let text = String(input.body || '').trim();
  if (input.quick_reply_id) {
    const set = (await listQuickReplies(scope)).find((s) => s.id === Number(input.quick_reply_id));
    if (!set) fail(404, 'Quick-reply set not found');
    options = set.options; text = text || set.prompt;
  } else if (String(input.options || '').trim()) {
    const o = D.cleanOptions(input.options); if (o.error) fail(400, o.error); options = o.value;
  }
  if (!text) fail(400, 'Write the reply');
  const why = gate({ token: !!token, open: D.withinWindow(link.last_inbound_at) });
  const id = await tx(async (db) => {
    const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason, created_by) VALUES (?,?,?,?,'outbound',?,'',?,?,?,?)",
      [scope.workspaceId, scope.projectId, t.id, t.channel, link.sender_id, text.slice(0, D.LIMITS.text), why ? 'blocked' : 'sending', why.slice(0, 200), scope.userId ?? null]);
    await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [r.insertId, `${why ? 'Draft: ' : ''}${text}`.replace(/\s+/g, ' ').slice(0, 200), t.id, scope.workspaceId]);
    await activity(db, scope, why ? 'message.blocked' : 'message.sent', r.insertId, `${D.CHANNEL_LABEL[t.channel]} reply`);
    return Number(r.insertId);
  });
  if (why) return { id, status: 'blocked', sent: false, reason: why };
  try {
    const res = await http(`${GRAPH}/me/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(D.sendBody(link.sender_id, text, options)) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error(String(j.error?.message || 'request failed').slice(0, 200));
    await q("UPDATE crm_messages SET status='sent', sent_at=CURRENT_TIMESTAMP(3), provider_message_id=? WHERE id=? AND workspace_id=? AND status='sending'", [String(j.message_id || '').slice(0, 255), id, scope.workspaceId]);
    return { id, status: 'sent', sent: true, reason: '' };
  } catch (e) {
    const msg = `Meta: ${String(e.message || 'send failed').slice(0, 200)}`;
    await q("UPDATE crm_messages SET status='failed', delivery_error=? WHERE id=? AND workspace_id=? AND status='sending'", [msg, id, scope.workspaceId]);
    return { id, status: 'failed', sent: false, reason: msg };
  }
}
