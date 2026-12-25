// Conversations, snippets, consent and campaign snapshots (GHL lane batch B3), ported from the ghl-clone starter.
// SMS SENDING IS OFF. An outbound SMS is a draft; "send" re-checks consent and returns a blocked reason. Nothing here
// talks to Twilio or a webhook. Email (jn107): "send" goes through src/crm/email-out.js, which sends over SMTP only when
// the workspace's outbound_email switch is ON (default OFF, Email settings) and SMTP_* is configured; otherwise it
// blocks with "Outbound email is off (Settings)" and the draft stays.
import { withSignature } from './account-w16.js'; // W1.6 D-A1-121
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity, touchContactDeals } from './store.js';
import { emitEvent } from './events.js';
import { earn } from './engagement.js'; // wave 2 lane 9: engagement points
import { requireJobAccess, contactOwnSql, requireContactOwn } from '../field/job-access.js'; // r11: assigned-only roles; W1.7 D-A1-129: only-my-contacts logins
import { cleanConds, cleanMatch, cleanSort, cleanDirection, parseAddressList, cleanSource, snippetVisible, canEditSnippet, snippetMatches, firstUnreadId, sourceLabel } from './inbox-rules-w21.js'; // W2.1
import { w45On } from './workflow-w45.js'; // W4.5 D-A3-016: run links on messages
import { storeUploads, attachStored, attachReady, filesOfMessages, recordMentions, checkFolder, attachToSnippet, copySnippetFiles, publicFileUrl, followersOf } from './inbox-w21.js'; // W2.1
import { queryContacts, readSmartList, renderMergeFields } from './depth.js';
import { isConfigured as smtpReady } from '../integrations/mail.js';
import { deliver } from './email-out.js';
import { notify, notifyMentions, managers } from './notifications.js';
import { getSlaSettings } from './inbox-sla.js';
import { AWAITING_AGE_SQL, slaFilterSql, slaState } from './sla-rules.js';
import { INBOX_CHANNELS } from './view-rules.js';
import { KIND_CHANNELS, cleanKind, jobContactIds } from './inbox-job-filter.js'; // RX-w5-23
import { failedValidation } from './email-health.js'; // GHL lane 12 (295): an address that failed the email check is not mailed
import { spin } from './email-rules.js'; // GHL lane 12 (294): {a|b} text variations per recipient
import { deliverText } from './phone/messages.js';
import { scrubSend } from './dnc.js'; // DNC-as-code: the scrub inside eligibility (Phase 1)
import { cleanMedia } from './phone/rules.js'; // lane 16: texts and WhatsApp go through the phone send gate

export const CHANNELS = ['email', 'sms', 'whatsapp']; // lane 16: WhatsApp rides the same interface as SMS
const chan = (v) => (CHANNELS.includes(v) ? v : fail(400, 'Choose email or SMS'));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const reader = { all: q, get: one, run: q };

export function sendingStatus() {
  const enabled = !!config.crm?.sendEnabled;
  // email.adapter: 'smtp' when SMTP_* is set; whether email really goes out is the workspace switch (email-out.emailStatus).
  return { enabled, provider: null, email: { adapter: smtpReady() ? 'smtp' : null }, reason: enabled ? 'Sending is switched on but no provider adapter is installed, so nothing can be sent.' : 'Sending is off. Messages are saved as drafts.' };
}
export function normalizeAddress(channel, raw) {
  const s = String(raw || '').trim();
  if (channel === 'email') return EMAIL.test(s) ? s.toLowerCase() : '';
  const d = s.replace(/[^\d+]/g, '');
  const digits = d.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return d.startsWith('+') && digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
}
async function contactRow(db, scope, id) {
  const c = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL', [idOf(id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  await requireContactOwn(scope, c.id, db); // W1.7 D-A1-129: a contact outside the login's set answers like one that does not exist
  return c;
}
async function convRow(db, scope, id, lock = false) {
  const c = await db.get(`SELECT * FROM crm_conversations WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Conversation'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Conversation not found');
  await requireContactOwn(scope, c.contact_id, db, 'Conversation not found'); // W1.7 D-A1-129: the conversations of other people's contacts are not found
  return c;
}
export async function touch(db, conv, msgId, preview) {
  await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=?, status=\'open\' WHERE id=?', [msgId, String(preview).replace(/\s+/g, ' ').slice(0, 200), conv.id]);
  if (conv.contact_id && conv.workspace_id) await touchContactDeals(db, { workspaceId: conv.workspace_id }, conv.contact_id); // BUG-028
}

// ---------- conversations ----------
export async function openConversation(scope, input) {
  const channel = chan(input.channel);
  return tx(async (db) => {
    const c = await contactRow(db, scope, input.contact_id);
    const existing = await db.get('SELECT id FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=?', [scope.projectId, c.id, channel]);
    if (existing) { await db.run('UPDATE crm_conversations SET deleted_at=NULL WHERE id=? AND workspace_id=?', [existing.id, scope.workspaceId]); return { id: existing.id, existed: true }; } // W2.1: opening a deleted thread restores it
    const r = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, channel]);
    await activity(db, scope, 'conversation.opened', r.insertId, `${channel}: ${c.name}`);
    return { id: r.insertId, existed: false };
  });
}
// jn107 (JN-289): open an email thread for a field job's collaborator (adjuster, inspector...). The collaborator's
// email is matched to a contact in the project, or a contact is added (source 'collaborator'), then the usual thread.
export async function openForCollaborator(scope, input) {
  const p = await one('SELECT * FROM field_collaborators WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.collaborator_id, 'Collaborator'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Collaborator not found');
  await requireJobAccess(scope, p.job_id, 'Collaborator not found'); // r11
  const email = normalizeAddress('email', p.email);
  if (!email) fail(400, 'This collaborator has no valid email');
  let c = await one('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND merged_into_id IS NULL', [scope.projectId, scope.workspaceId, email]);
  if (!c) {
    await q("INSERT IGNORE INTO crm_contacts (workspace_id, project_id, name, email, phone, company, source) VALUES (?,?,?,?,?,?,'collaborator')", [scope.workspaceId, scope.projectId, String(p.name).slice(0, 160), email, String(p.phone || '').slice(0, 40), String(p.company || '').slice(0, 160)]);
    c = await one('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=?', [scope.projectId, scope.workspaceId, email]);
  }
  return openConversation(scope, { contact_id: c.id, channel: 'email' });
}
// W2.1 GHL-039: filter groups (all / any), follower, mention and last-message-direction filters, sort, deleted view, and the
// W1.7 only-my-contacts rule. One condition becomes one SQL fragment; conditions of a group are joined with AND or OR.
function condSql(c, scope) {
  switch (c.f) {
    case 'channel': return { sql: 'v.channel=?', args: [c.v] };
    case 'assigned': return c.v === 'me' ? { sql: 'v.assigned_to=?', args: [scope.userId ?? 0] } : c.v === 'none' ? { sql: 'v.assigned_to IS NULL', args: [] } : { sql: 'v.assigned_to=?', args: [Number(c.v)] };
    case 'tag': return { sql: 'EXISTS (SELECT 1 FROM crm_contact_tags tg WHERE tg.contact_id=c.id AND tg.workspace_id=v.workspace_id AND tg.tag=?)', args: [c.v] };
    case 'status': return { sql: 'v.status=?', args: [c.v] };
    case 'unread': return { sql: 'v.last_message_id > COALESCE(r.last_read_id, 0)', args: [] };
    case 'starred': return { sql: 'v.starred=1', args: [] };
    case 'direction': return { sql: 'lm.direction=?', args: [c.v === 'in' ? 'inbound' : 'outbound'] };
    case 'follower': return { sql: 'EXISTS (SELECT 1 FROM crm_conversation_followers fo WHERE fo.conversation_id=v.id AND fo.workspace_id=v.workspace_id AND fo.user_id=?)', args: [scope.userId ?? 0] };
    case 'mention': return { sql: 'EXISTS (SELECT 1 FROM crm_message_mentions mm WHERE mm.conversation_id=v.id AND mm.workspace_id=v.workspace_id AND mm.user_id=?)', args: [scope.userId ?? 0] };
    default: return null;
  }
}
// filter: unread | all | recent | starred | mine | closed | deleted (owner/admin). Also: channel (email | sms | chat), assigned (me | none | a user id),
// tag (a contact tag), sla (overdue | due_soon), direction (in | out: who sent the last message), follower=me, mention=me,
// conds ("channel:sms;tag:hot") with match (all | any), sort (newest | oldest | name). Each row carries sla_state and sla_minutes_left while a customer message
// waits for a reply and the workspace SLA is on (GHL-040 saved views and GHL-043 SLAs).
export async function listConversations(scope, { filter = 'all', channel, search = '', assigned = '', tag = '', sla: slaWhich = '', direction = '', follower = '', mention = '', conds = '', match = 'all', sort = 'newest', kind = '', job = '' } = {}) {
  const sla = await getSlaSettings(scope.workspaceId);
  const args = [scope.userId ?? 0, scope.workspaceId, scope.projectId];
  let where = 'v.workspace_id=? AND v.project_id=?';
  const groupConds = cleanConds(conds);
  const groupSetsStatus = groupConds.some((c) => c.f === 'status');
  if (filter === 'deleted') where += ' AND v.deleted_at IS NOT NULL AND v.status IN (\'open\', \'closed\')'; else where += ' AND v.deleted_at IS NULL';
  if (filter === 'deleted' && scope.role !== 'owner' && scope.role !== 'admin') where += ' AND 1=0'; // only an owner or admin sees what was deleted
  if (filter === 'closed') where += " AND v.status='closed'"; else if (filter !== 'deleted' && !groupSetsStatus) where += " AND v.status='open'";
  if (filter === 'starred') where += ' AND v.starred=1';
  if (filter === 'mine') { where += ' AND v.assigned_to=?'; args.push(scope.userId ?? 0); }
  if (filter === 'unread') where += ' AND v.last_message_id > COALESCE(r.last_read_id, 0)';
  if (filter === 'recent') where += ' AND v.last_message_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';
  if (channel && INBOX_CHANNELS.includes(channel)) { where += ' AND v.channel=?'; args.push(channel); }
  // RX-w5-23: All / Emails / Texts tab (kind) and per-job filter (job): the job's primary contact plus its field_job_contacts.
  const kindChannels = KIND_CHANNELS[cleanKind(kind)];
  if (kindChannels) { where += ` AND v.channel IN (${kindChannels.map(() => '?').join(',')})`; args.push(...kindChannels); }
  if (String(job ?? '').trim() !== '') {
    const ids = await jobContactIds(scope, job);
    if (!ids || !ids.length) where += ' AND 1=0';
    else { where += ` AND v.contact_id IN (${ids.map(() => '?').join(',')})`; args.push(...ids); }
  }
  if (assigned === 'me') { where += ' AND v.assigned_to=?'; args.push(scope.userId ?? 0); }
  else if (assigned === 'none') where += ' AND v.assigned_to IS NULL';
  else if (/^\d{1,10}$/.test(String(assigned)) && Number(assigned) > 0) { where += ' AND v.assigned_to=?'; args.push(Number(assigned)); }
  if (tag) { where += ' AND EXISTS (SELECT 1 FROM crm_contact_tags tg WHERE tg.contact_id=c.id AND tg.workspace_id=v.workspace_id AND tg.tag=?)'; args.push(String(tag).trim().toLowerCase().slice(0, 50)); }
  if (slaWhich === 'overdue' || slaWhich === 'due_soon') where += slaFilterSql(sla, slaWhich);
  for (const [f, v] of [['direction', cleanDirection(direction)], ['follower', follower === 'me' ? 'me' : ''], ['mention', mention === 'me' ? 'me' : '']]) {
    if (!v) continue;
    const p = condSql({ f, v }, scope); where += ` AND ${p.sql}`; args.push(...p.args);
  }
  if (groupConds.length) {
    const parts = groupConds.map((c) => condSql(c, scope));
    where += ` AND (${parts.map((p) => p.sql).join(cleanMatch(match) === 'any' ? ' OR ' : ' AND ')})`;
    for (const p of parts) args.push(...p.args);
  }
  if (search) { where += ' AND (c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ? OR v.last_preview LIKE ?)'; const s = `%${String(search).slice(0, 120)}%`; args.push(s, s, s, s); }
  const mine = await contactOwnSql(scope, 'c'); where += mine.sql; args.push(...mine.args); // W1.7 D-A1-129: only the conversations of this login's contacts
  const order = cleanSort(sort) === 'oldest' ? 'COALESCE(v.last_message_at, v.created_at) ASC, v.id ASC' : cleanSort(sort) === 'name' ? 'c.name ASC, v.id DESC' : 'COALESCE(v.last_message_at, v.created_at) DESC, v.id DESC';
  const rows = await q(`SELECT v.*, c.name AS contact_name, c.email AS contact_email, c.phone AS contact_phone, u.name AS assignee_name, lm.direction AS last_direction,
      (v.last_message_id > COALESCE(r.last_read_id, 0)) AS unread, ${AWAITING_AGE_SQL} AS awaiting_age
    FROM crm_conversations v JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id
    LEFT JOIN crm_conversation_reads r ON r.conversation_id=v.id AND r.user_id=?
    LEFT JOIN crm_messages lm ON lm.id=v.last_message_id AND lm.workspace_id=v.workspace_id
    LEFT JOIN users u ON u.id=v.assigned_to AND u.workspace_id=v.workspace_id
    WHERE ${where} ORDER BY ${order} LIMIT 200`, args);
  return rows.map((r) => {
    const st = r.status === 'open' ? slaState(r.awaiting_age, sla) : null;
    return { ...r, unread: !!Number(r.unread), starred: !!r.starred, sla_state: st ? st.state : null, sla_minutes_left: st ? st.minutes_left : null };
  });
}
export async function readConversation(scope, id, { markRead = true } = {}) {
  const conv = await convRow(reader, scope, id);
  const messages = await q("SELECT m.*, u.name AS author FROM crm_messages m LEFT JOIN users u ON u.id=m.created_by AND u.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.conversation_id=? AND m.status<>'discarded' ORDER BY m.id LIMIT 500", [scope.workspaceId, conv.id]);
  // W2.1 D-A2-049: where this person had read up to BEFORE this view, so the thread can show a New divider and jump to it.
  const before = scope.userId ? await one('SELECT last_read_id FROM crm_conversation_reads WHERE conversation_id=? AND user_id=? AND workspace_id=?', [conv.id, scope.userId, scope.workspaceId]) : null;
  const prevReadId = Number(before?.last_read_id || 0);
  if (markRead && scope.userId && conv.last_message_id) {
    await q('INSERT INTO crm_conversation_reads (conversation_id, user_id, workspace_id, project_id, last_read_id) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE last_read_id=GREATEST(last_read_id, VALUES(last_read_id))', [conv.id, scope.userId, scope.workspaceId, scope.projectId, conv.last_message_id]);
  }
  const fileMap = await filesOfMessages(scope, messages.map((m) => m.id));
  // W4.5 D-A3-016: with CRM_WORKFLOW_RUN_LINKS on, a message a workflow run sent links to that run's step log (same project only).
  // Off, the new workflow_run_id column is left out of the message, so the page data is as before.
  const runLinks = w45On('workflowRunLinks');
  const runIds = runLinks ? [...new Set(messages.map((m) => Number(m.workflow_run_id)).filter(Boolean))] : [];
  const runWf = new Map(runIds.length ? (await q(`SELECT id, workflow_id FROM crm_workflow_runs WHERE workspace_id=? AND project_id=? AND id IN (${runIds.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...runIds])).map((r) => [Number(r.id), Number(r.workflow_id)]) : []);
  for (const m of messages) {
    m.files = fileMap.get(Number(m.id)) || []; m.source = sourceLabel(m);
    if (!config.crm?.smsFromNumber && !config.crm?.smsAnalyticsV2) delete m.from_number_id; // lane C: the new column stays out of the page data while its flags are off
    if (!runLinks) { delete m.workflow_run_id; delete m.workflow_step_seq; continue; }
    const wid = runWf.get(Number(m.workflow_run_id));
    if (wid) m.run_link = `/crm/workflows?project=${Number(scope.projectId)}&w=${wid}&tab=logs&run_id=${Number(m.workflow_run_id)}#step-${Number(m.workflow_step_seq) || 0}`;
  }
  return { conversation: conv, messages, prevReadId, firstUnreadId: firstUnreadId(messages, prevReadId), followers: await followersOf(scope, conv.id) };
}
export async function updateConversation(scope, input) {
  return tx(async (db) => {
    const conv = await convRow(db, scope, input.conversation_id, true);
    const sets = []; const args = [];
    if (input.status !== undefined) { if (!['open', 'closed'].includes(input.status)) fail(400, 'Status is open or closed'); sets.push('status=?'); args.push(input.status); }
    if (input.starred !== undefined) { sets.push('starred=?'); args.push(['1', 'true', 'on', true, 1].includes(input.starred) ? 1 : 0); }
    if (input.assigned_to !== undefined) {
      let uid = null;
      if (input.assigned_to !== '' && input.assigned_to !== null) {
        uid = idOf(input.assigned_to, 'Assignee');
        if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [uid, scope.workspaceId])) fail(400, 'Assignee must belong to this workspace');
      }
      sets.push('assigned_to=?'); args.push(uid);
    }
    if (!sets.length) fail(400, 'Nothing to change');
    await db.run(`UPDATE crm_conversations SET ${sets.join(', ')} WHERE id=?`, [...args, conv.id]);
    await activity(db, scope, 'conversation.updated', conv.id, sets.map((x) => x.split('=')[0]).join(', '));
    return { id: conv.id };
  });
}
export async function markUnread(scope, input) {
  const conv = await convRow(reader, scope, input.conversation_id);
  await q('INSERT INTO crm_conversation_reads (conversation_id, user_id, workspace_id, project_id, last_read_id) VALUES (?,?,?,?,0) ON DUPLICATE KEY UPDATE last_read_id=0', [conv.id, scope.userId, scope.workspaceId, scope.projectId]);
  return { id: conv.id };
}

// ---------- messages ----------
// Outbound draft: destination is the contact's current address for the channel, frozen on the draft.
export async function saveDraft(scope, input) {
  const body = str(input.body, { max: 10000, min: 1, label: 'Message' });
  const conv0 = await convRow(reader, scope, input.conversation_id);
  // W2.1 GHL-027: CC and BCC are email only. A bad address refuses the whole draft so nothing is silently dropped.
  const cc = conv0.channel === 'email' ? parseAddressList(input.cc, 'CC') : { value: [] };
  const bcc = conv0.channel === 'email' ? parseAddressList(input.bcc, 'BCC') : { value: [] };
  if (cc.error) fail(400, cc.error);
  if (bcc.error) fail(400, bcc.error);
  // W2.1 D-A2-002: files from the composer (multipart), checked against the channel's limits before anything is stored.
  const stored = await storeUploads(scope, conv0.channel, input.attachments);
  // Roofr L5 RX-w5-25: files of this contact's jobs, chosen by id (field_documents of the same workspace and project; documents.view needed).
  let jobFiles = [];
  if (conv0.channel === 'email' && input.attach) {
    jobFiles = await (await import('../field/send-dialog.js')).pickJobFiles(scope, input.attach, { contactId: conv0.contact_id });
    const why = (await import('./inbox-rules-w21.js')).attachmentError('email', [...stored, ...jobFiles].map((f) => ({ name: f.name, size: f.size_bytes })));
    if (why) fail(400, why);
  }
  return tx(async (db) => {
    const conv = await convRow(db, scope, input.conversation_id, true);
    if (conv.channel === 'call') fail(400, 'This is the call log. Open the text thread to reply.'); // lane 16
    if (conv.channel === 'fb' || conv.channel === 'ig') fail(400, 'Reply to Messenger and Instagram messages from Social messages (crm/social-dm), where quick-reply buttons are available.'); // W2.4 GHL-028
    const contact = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [conv.contact_id, scope.workspaceId]);
    let rendered = await renderMergeFields(scope, body, contact.id);
    if (conv.channel === 'email' && !input.message_id) { // W1.6 D-A1-121: the author's own signature, per their setting (new email or reply)
      const reply = !!(await db.get("SELECT id FROM crm_messages WHERE conversation_id=? AND workspace_id=? AND direction='inbound' LIMIT 1", [conv.id, scope.workspaceId]));
      rendered = await withSignature(db, scope, rendered, { isReply: reply });
    }
    let bodyHtml = null;
    if (conv.channel === 'email' && input.body_style === 'rich') {
      const { formattedEmail } = await import('./conversation-format.js');
      const message = formattedEmail(rendered);
      rendered = message.text;
      bodyHtml = message.html;
    }
    const subject = conv.channel === 'email' ? str(input.subject, { max: 200, label: 'Subject' }) : '';
    const destination = conv.channel === 'chat' ? '' : normalizeAddress(conv.channel, conv.channel === 'email' ? contact.email : contact.phone);
    if (input.message_id) {
      const m = await db.get('SELECT * FROM crm_messages WHERE id=? AND conversation_id=? AND workspace_id=? FOR UPDATE', [idOf(input.message_id, 'Draft'), conv.id, scope.workspaceId]);
      if (!m || m.direction !== 'outbound' || !['draft', 'blocked'].includes(m.status)) fail(404, 'Draft not found');
      if (Number(input.revision) !== m.revision) fail(409, 'This draft changed. Refresh before saving.');
      await db.run("UPDATE crm_messages SET body=?, body_html=CASE WHEN ? THEN ? ELSE body_html END, subject=?, destination=?, cc=?, bcc=?, status='draft', blocked_reason='', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [rendered, ['rich','plain'].includes(input.body_style), bodyHtml, subject, destination, cc.value.join(', '), bcc.value.join(', '), m.id, scope.workspaceId]);
      await attachStored(db, scope, m.id, stored, conv.channel);
      await attachStored(db, scope, m.id, jobFiles, conv.channel);
      await attachReady(db, scope, m.id, input.attachment_ids, conv.channel);
      return { id: m.id, status: 'draft' };
    }
    const src = cleanSource(input.source_type || (scope.via === 'api' ? 'api' : scope.userId ? 'person' : ''), input.source_name);
    const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, body_html, status, created_by, cc, bcc, source_type, source_name) VALUES (?,?,?,?,'outbound',?,?,?,?,'draft',?,?,?,?,?)",
      [scope.workspaceId, scope.projectId, conv.id, conv.channel, destination, subject, rendered, bodyHtml, scope.userId ?? null, cc.value.join(', '), bcc.value.join(', '), src.source_type, src.source_name]);
    await attachStored(db, scope, r.insertId, stored, conv.channel);
    await attachStored(db, scope, r.insertId, jobFiles, conv.channel);
    await attachReady(db, scope, r.insertId, input.attachment_ids, conv.channel);
    if (input.snippet_id) { // a snippet's own files ride along; a file the channel cannot take is skipped, never a failed draft
      const t = await db.get('SELECT id, shared, owner_id FROM crm_message_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.snippet_id, 'Snippet'), scope.workspaceId, scope.projectId]);
      if (t && snippetVisible(t, scope.userId, scope.role)) await copySnippetFiles(db, scope, t.id, r.insertId, conv.channel);
    }
    let media = conv.channel === 'sms' || conv.channel === 'whatsapp' ? cleanMedia(input.media_urls) : []; // lane 16: MMS / WhatsApp attachments
    if (conv.channel === 'sms' || conv.channel === 'whatsapp') { // uploaded files go out as signed links the provider can fetch
      const own = await db.all("SELECT id FROM crm_message_files WHERE workspace_id=? AND message_id=? AND status='ready' ORDER BY id", [scope.workspaceId, r.insertId]);
      media = cleanMedia([...media, ...own.map((f) => publicFileUrl(Number(f.id)))]);
    }
    if (media.length) await db.run('UPDATE crm_messages SET media_urls=? WHERE id=? AND workspace_id=?', [JSON.stringify(media), r.insertId, scope.workspaceId]);
    // 2026-10-31: a WhatsApp draft may name an approved Meta template (sent as the template when the 24-hour window is closed)
    if (conv.channel === 'whatsapp' && input.wa_template) {
      const [name, language = 'en_US'] = String(input.wa_template).split(':');
      const t = await db.get("SELECT name, language FROM crm_whatsapp_templates WHERE workspace_id=? AND project_id=? AND name=? AND language=? AND status='approved'", [scope.workspaceId, scope.projectId, name, language]);
      if (!t) fail(400, 'That WhatsApp template is not approved for this business');
      await db.run('UPDATE crm_messages SET wa_template=? WHERE id=? AND workspace_id=?', [`${t.name}:${t.language}`, r.insertId, scope.workspaceId]);
    }
    await touch(db, conv, r.insertId, `Draft: ${rendered}`);
    await activity(db, scope, 'message.drafted', r.insertId, `${conv.channel} draft`);
    return { id: r.insertId, status: 'draft' };
  });
}
export async function addNote(scope, input) {
  const body = str(input.body, { max: 10000, min: 1, label: 'Note' });
  return tx(async (db) => {
    const conv = await convRow(db, scope, input.conversation_id, true);
    const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, created_by) VALUES (?,?,?,?,'note',?,'note',?)", [scope.workspaceId, scope.projectId, conv.id, conv.channel, body, scope.userId ?? null]);
    await touch(db, conv, r.insertId, `Note: ${body}`);
    const mentioned = await notifyMentions(db, scope, body, { title: 'Mentioned in a conversation note', url: `/crm/conversations?project=${scope.projectId}&c=${conv.id}` }); // jn107
    await recordMentions(db, scope, conv, r.insertId, mentioned); // W2.1 GHL-039: the Mentions filter
    return { id: r.insertId };
  });
}
// Staff record a message the contact sent through another channel (a text to a personal phone, an email reply).
export async function logInbound(scope, input) {
  const body = str(input.body, { max: 10000, min: 1, label: 'Message' });
  return tx(async (db) => {
    const conv = await convRow(db, scope, input.conversation_id, true);
    const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, subject, body, status, created_by, source_type) VALUES (?,?,?,?,'inbound',?,?,'received',?,?)",
      [scope.workspaceId, scope.projectId, conv.id, conv.channel, str(input.subject, { max: 200, label: 'Subject' }), body, scope.userId ?? null, scope.userId ? 'person' : '']);
    await touch(db, conv, r.insertId, body);
    await activity(db, scope, 'message.received', r.insertId, `${conv.channel} logged by staff`);
    await emitEvent(db, scope, 'customer_replied', conv.contact_id, { channel: conv.channel, conversation_id: conv.id, body: body.slice(0, 500), subject: str(input.subject, { max: 200, label: 'Subject' }) });
    await earn(db, scope, conv.contact_id, 'reply'); // wave 2 lane 9: engagement points
    await notifyReceived(db, scope, conv, body); // jn107
    return { id: r.insertId };
  });
}
// jn107 (JN-149/158): a received message notifies the conversation's assignee, or the owners/admins when nobody is
// assigned. The person who logged it is not notified about their own entry.
export async function notifyReceived(db, scope, conv, body) {
  const to = conv.assigned_to ? [conv.assigned_to] : await managers(scope.workspaceId, db);
  const c = await db.get('SELECT name FROM crm_contacts WHERE id=? AND workspace_id=?', [conv.contact_id, scope.workspaceId]);
  return notify(scope, to.filter((id) => id !== scope.userId), { kind: 'message_received', title: `New ${conv.channel === 'email' ? 'email' : conv.channel === 'chat' ? 'chat message' : 'text'} from ${c?.name || 'a contact'}`, body: String(body).slice(0, 300), url: `/crm/conversations?project=${scope.projectId}&c=${conv.id}` }, { db });
}
export async function discardDraft(scope, input) {
  return tx(async (db) => {
    const m = await db.get("SELECT * FROM crm_messages WHERE id=? AND workspace_id=? AND project_id=? AND direction='outbound' FOR UPDATE", [idOf(input.message_id, 'Draft'), scope.workspaceId, scope.projectId]);
    if (!m || !['draft', 'blocked'].includes(m.status)) fail(404, 'Draft not found');
    await db.run("UPDATE crm_messages SET status='discarded', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [m.id]);
    return { id: m.id, status: 'discarded' };
  });
}
// Why a draft cannot go out.
// Email (Marcos, 2026-11-13): no consent has to be on file. The contact is mailed unless they opted out: an unsubscribe link,
// a spam complaint, a hard bounce or a person setting do-not-disturb (suppressed, or status revoked) stops every email to
// them, whatever address they have now. An address that failed the email check is not mailed either. The unsubscribe link,
// the workspace switch, quiet hours and the daily cap in email-out.js still apply.
// Texts and WhatsApp are unchanged: consent must be granted for the exact number and not suppressed.
export async function eligibility(db, scope, contactId, channel, destination, now = new Date()) {
  if (!destination) return channel === 'email' ? 'No valid email address' : 'No valid mobile number';
  // W1.6 D-A1-038: a flagged sample contact never receives a message.
  const sample = await db.get('SELECT is_sample FROM crm_contacts WHERE id=? AND workspace_id=?', [contactId, scope.workspaceId]);
  if (Number(sample?.is_sample) === 1) return 'Sample data never receives messages';
  const consent = await db.get('SELECT * FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=?', [contactId, channel, scope.workspaceId]);
  if (channel === 'email') {
    if (consent && Number(consent.suppressed) === 1) return 'Address is suppressed (unsubscribed or bounced)';
    if (consent && consent.status === 'revoked') return 'The contact opted out of email';
    return (await failedValidation(db, scope.workspaceId, destination)) || null;
  }
  // DNC-as-code (GTM Executors Phase 1): the scrub sits inside this gate —
  // the one every campaign send and workflow text passes — and there is no
  // bypass flag. It rules, in order: invalid number, internal suppression,
  // the Do Not Call registry, consent (the three rulings below, with their
  // exact historical wording, are its consent step), and recipient-local
  // quiet hours. Every refusal is logged with its reason (src/crm/dnc.js).
  const verdict = await scrubSend(db, scope, { contactId, channel, destination, now, context: 'eligibility' });
  if (verdict.verdict !== 'allow') return verdict.text;
  return null;
}
// SMS "send" never sends: with sending off (or no adapter) it records why the draft is blocked and keeps it.
// Email goes to the SMTP adapter, which applies the workspace switch, consent, quiet hours and the daily cap.
// W4.1 D-A3-037: a released staff reply raises User Replied. Only a send that really went out counts (a blocked or queued one does not).
export async function requestSend(scope, input) {
  const out = await requestSendInner(scope, input);
  if (out && (out.sent === true || out.status === 'sent')) await (await import('./workflow-w41.js')).emitUserReplied(scope, Number(out.id ?? input.message_id), { automated: input?.automated === true });
  return out;
}
async function requestSendInner(scope, input) {
  const chatHead = await one("SELECT id, conversation_id FROM crm_messages WHERE id=? AND workspace_id=? AND project_id=? AND direction='outbound' AND channel='chat' AND status IN ('draft','blocked')", [idOf(input.message_id, 'Draft'), scope.workspaceId, scope.projectId]);
  if (chatHead) return releaseChat(scope, chatHead.id);
  const head = await one("SELECT channel FROM crm_messages WHERE id=? AND workspace_id=? AND project_id=? AND direction='outbound'", [idOf(input.message_id, 'Draft'), scope.workspaceId, scope.projectId]);
  if (head?.channel === 'email') {
    const out = await deliver(scope.workspaceId, Number(input.message_id), { projectId: scope.projectId, actorId: scope.userId ?? null });
    if (out.skip) fail(404, 'Draft not found');
    return out;
  }
  if (head?.channel === 'sms' || head?.channel === 'whatsapp') { // lane 16: the text goes out only when every phone gate is open; else it stays a draft with the reason
    const out = await deliverText(scope, idOf(input.message_id, 'Draft'));
    if (out.skip) fail(404, 'Draft not found');
    return out;
  }
  return tx(async (db) => {
    const m = await db.get("SELECT m.*, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' FOR UPDATE", [idOf(input.message_id, 'Draft'), scope.workspaceId, scope.projectId]);
    if (!m || !['draft', 'blocked'].includes(m.status)) fail(404, 'Draft not found');
    const why = (await eligibility(db, scope, m.contact_id, m.channel, m.destination)) || sendingStatus().reason;
    await db.run("UPDATE crm_messages SET status='blocked', blocked_reason=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [why.slice(0, 200), m.id]);
    await activity(db, scope, 'message.blocked', m.id, why);
    return { id: m.id, status: 'blocked', reason: why, sent: false };
  });
}

// Website chat has no provider and no consent step: the visitor started the conversation and is reading the widget right now,
// so a staff reply is "sent" the moment it is released and shows in the widget on its next poll.
async function releaseChat(scope, messageId) {
  return tx(async (db) => {
    const m = await db.get("SELECT * FROM crm_messages WHERE id=? AND workspace_id=? AND project_id=? AND direction='outbound' AND channel='chat' FOR UPDATE", [messageId, scope.workspaceId, scope.projectId]);
    if (!m || !['draft', 'blocked'].includes(m.status)) fail(404, 'Draft not found');
    await db.run("UPDATE crm_messages SET status='sent', sent_at=CURRENT_TIMESTAMP(3), blocked_reason='', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [m.id, scope.workspaceId]);
    await db.run('UPDATE crm_conversations SET last_preview=? WHERE id=? AND workspace_id=?', [String(m.body).replace(/\s+/g, ' ').slice(0, 200), m.conversation_id, scope.workspaceId]);
    await activity(db, scope, 'message.sent', m.id, 'chat reply');
    return { id: m.id, status: 'sent', sent: true };
  });
}
// One step for the chat composer: write the reply and release it. Only for a chat conversation.
export async function sendChatReply(scope, input) {
  const conv = await convRow(reader, scope, input.conversation_id);
  if (conv.channel !== 'chat') fail(400, 'This is not a chat conversation');
  const out = await saveDraft(scope, { conversation_id: conv.id, body: input.body });
  return releaseChat(scope, out.id);
}

// ---------- consent ----------
// GHL-424 Contact DND: raised only when a channel's suppressed flag really flips (on to on, or off to off, raises nothing, so a
// workflow whose own step switches DND on can never trigger itself). Callers pass the flag as it was before their write.
export async function emitDndChange(db, scope, contactId, channel, wasSuppressed, nowSuppressed, source) {
  if (!!Number(wasSuppressed) === !!Number(nowSuppressed)) return false;
  return emitEvent(db, scope, 'contact_dnd', contactId, { channel, dnd: Number(nowSuppressed) ? 'on' : 'off', source });
}
export async function setConsent(scope, input) {
  const channel = chan(input.channel);
  const status = ['granted', 'unknown', 'revoked'].includes(input.status) ? input.status : fail(400, 'Status is granted, unknown or revoked');
  const source = str(input.source, { max: 120, min: 1, label: 'Source of consent (where and how it was given)' });
  return tx(async (db) => {
    const c = await contactRow(db, scope, input.contact_id);
    const address = normalizeAddress(channel, channel === 'email' ? c.email : c.phone);
    if (!address) fail(400, channel === 'email' ? 'This contact has no valid email' : 'This contact has no valid mobile number');
    const suppressed = ['1', 'true', 'on', true, 1].includes(input.suppressed) ? 1 : 0;
    const was = await db.get('SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=? FOR UPDATE', [c.id, channel, scope.workspaceId]);
    await db.run(`INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source, updated_by) VALUES (?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE address=VALUES(address), status=VALUES(status), suppressed=VALUES(suppressed), source=VALUES(source), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
      [c.id, channel, scope.workspaceId, scope.projectId, address, status, suppressed, source, scope.userId ?? null]);
    await activity(db, scope, 'consent.recorded', c.id, `${channel}: ${status}${suppressed ? ' (suppressed)' : ''} · ${source}`);
    await emitDndChange(db, scope, c.id, channel, was?.suppressed, suppressed, 'consent');
    return { contact_id: c.id, channel, status, address };
  });
}
export async function consentFor(scope, contactId) {
  return q('SELECT channel, address, status, suppressed, source, updated_at FROM crm_consent WHERE workspace_id=? AND project_id=? AND contact_id=?', [scope.workspaceId, scope.projectId, contactId]);
}

// ---------- snippets (templates) ----------
// W2.1 GHL-035 / F-127: snippets sit in folders, can be personal (only their author, and an owner or admin, see them) and are
// searchable. A snippet may carry files (pictures or a PDF) that go onto the message when it is used.
export async function listTemplates(scope, channel, { search = '', folder = '' } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (channel && CHANNELS.includes(channel)) { w += ' AND t.channel=?'; args.push(channel); }
  if (folder === 'none') w += ' AND t.folder_id IS NULL';
  else if (/^\d{1,12}$/.test(String(folder))) { w += ' AND t.folder_id=?'; args.push(Number(folder)); }
  const rows = await q(`SELECT t.*, f.name AS folder_name, u.name AS owner_name, (SELECT COUNT(*) FROM crm_message_files mf WHERE mf.template_id=t.id AND mf.workspace_id=t.workspace_id AND mf.status='ready') AS file_count
    FROM crm_message_templates t LEFT JOIN crm_snippet_folders f ON f.id=t.folder_id AND f.workspace_id=t.workspace_id LEFT JOIN users u ON u.id=t.owner_id AND u.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND t.project_id=?${w} ORDER BY f.name IS NULL, f.name, t.name LIMIT 500`, args);
  return rows.filter((t) => snippetVisible(t, scope.userId, scope.role) && snippetMatches(t, search)).slice(0, 200)
    .map((t) => ({ ...t, shared: Number(t.shared) !== 0, file_count: Number(t.file_count) || 0, can_edit: canEditSnippet(t, scope.userId, scope.role) }));
}
export async function saveTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const channel = chan(input.channel);
  const body = str(input.body, { max: 10000, min: 1, label: 'Body' });
  const subject = channel === 'email' ? str(input.subject, { max: 200, label: 'Subject' }) : '';
  const shared = input.shared === undefined ? undefined : (['1', 'true', 'on', true, 1].includes(input.shared) ? 1 : 0);
  const stored = await storeUploads(scope, channel, input.attachments);
  return tx(async (db) => {
    const folderId = input.folder_id === undefined ? undefined : await checkFolder(db, scope, input.folder_id);
    if (input.template_id) {
      const t = await db.get('SELECT * FROM crm_message_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.template_id, 'Snippet'), scope.workspaceId, scope.projectId]);
      if (!t || !snippetVisible(t, scope.userId, scope.role)) fail(404, 'Snippet not found');
      if (!canEditSnippet(t, scope.userId, scope.role)) fail(403, 'Only the person who made this snippet, or an owner or admin, can change it');
      if (Number(input.revision) !== t.revision) fail(409, 'This snippet changed. Refresh before saving.');
      await db.run('UPDATE crm_message_templates SET name=?, channel=?, subject=?, body=?, folder_id=?, shared=?, revision=revision+1 WHERE id=? AND workspace_id=?',
        [name, channel, subject, body, folderId === undefined ? t.folder_id : folderId, shared === undefined ? t.shared : shared, t.id, scope.workspaceId]);
      if (input.drop_file) await db.run("UPDATE crm_message_files SET status='removed' WHERE id=? AND template_id=? AND workspace_id=?", [idOf(input.drop_file, 'File'), t.id, scope.workspaceId]);
      await attachToSnippet(db, scope, t.id, stored);
      return { id: t.id };
    }
    const r = await db.run('INSERT INTO crm_message_templates (workspace_id, project_id, name, channel, subject, body, folder_id, shared, owner_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, channel, subject, body, folderId ?? null, shared ?? 1, scope.userId ?? null]);
    await attachToSnippet(db, scope, r.insertId, stored);
    await activity(db, scope, 'snippet.created', r.insertId, name);
    return { id: r.insertId };
  });
}
export async function deleteTemplate(scope, input) {
  const t = await one('SELECT * FROM crm_message_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Snippet'), scope.workspaceId, scope.projectId]);
  if (!t || !snippetVisible(t, scope.userId, scope.role)) fail(404, 'Snippet not found');
  if (!canEditSnippet(t, scope.userId, scope.role)) fail(403, 'Only the person who made this snippet, or an owner or admin, can delete it');
  await q('DELETE FROM crm_message_templates WHERE id=? AND workspace_id=? AND project_id=?', [t.id, scope.workspaceId, scope.projectId]);
  await q("UPDATE crm_message_files SET status='removed' WHERE template_id=? AND workspace_id=?", [t.id, scope.workspaceId]);
  return { deleted: true };
}

// W2.1 GHL-049: add a message a contact sent through some other route to their thread. The contact is named by id, or matched by
// email or phone in this project. Staff-side or API-key callers use the usual write rules; the inbound webhook calls it for its project.
export async function appendInbound(scope, input) {
  const channel = chan(input.channel);
  const body = str(input.body, { max: 10000, min: 1, label: 'Message' });
  let contactId = input.contact_id ? idOf(input.contact_id, 'Contact') : null;
  if (!contactId) {
    const email = normalizeAddress('email', input.email);
    const phone = String(input.phone ?? '').replace(/\D/g, '').slice(-15);
    if (!email && phone.length < 7) fail(400, 'Name the contact: contact_id, email or phone');
    const { matchContact } = await import('./inbound-hooks.js');
    const found = await matchContact(reader, scope, email, phone);
    if (!found) fail(404, 'Contact not found');
    contactId = found.id;
  }
  const opened = await openConversation(scope, { contact_id: contactId, channel });
  const src = cleanSource(input.source_type || (scope.via === 'api' ? 'api' : 'person'), input.source_name);
  return tx(async (db) => {
    const conv = await convRow(db, scope, opened.id, true);
    const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, subject, body, status, created_by, source_type, source_name) VALUES (?,?,?,?,'inbound',?,?,'received',?,?,?)",
      [scope.workspaceId, scope.projectId, conv.id, conv.channel, str(input.subject, { max: 200, label: 'Subject' }), body, scope.userId ?? null, src.source_type, src.source_name]);
    await touch(db, conv, r.insertId, body);
    await activity(db, scope, 'message.received', r.insertId, `${conv.channel} added through ${src.source_type || 'a person'}`);
    await emitEvent(db, scope, 'customer_replied', conv.contact_id, { channel: conv.channel, conversation_id: conv.id, body: body.slice(0, 500), subject: str(input.subject, { max: 200, label: 'Subject' }) });
    await earn(db, scope, conv.contact_id, 'reply');
    await notifyReceived(db, scope, conv, body);
    return { id: r.insertId, conversation_id: conv.id, contact_id: conv.contact_id };
  });
}

// ---------- campaigns (snapshot drafts) ----------
export async function listCampaigns(scope) {
  return q(`SELECT k.*, (SELECT COUNT(*) FROM crm_campaign_recipients r WHERE r.campaign_id=k.id AND r.eligibility='eligible') AS eligible,
    (SELECT COUNT(*) FROM crm_campaign_recipients r WHERE r.campaign_id=k.id AND r.eligibility='excluded') AS excluded
    FROM crm_campaigns k WHERE k.workspace_id=? AND k.project_id=? ORDER BY k.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
}
export async function saveCampaign(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Campaign name' });
  const channel = chan(input.channel);
  const body = str(input.body, { max: 10000, min: 1, label: 'Message' });
  const subject = channel === 'email' ? str(input.subject, { max: 200, min: 1, label: 'Subject' }) : '';
  const listId = input.list_id ? (await readSmartList(scope, input.list_id)).id : null;
  return tx(async (db) => {
    if (input.campaign_id) {
      const k = await db.get('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]);
      if (!k) fail(404, 'Campaign not found');
      if (k.status !== 'draft') fail(409, 'A snapshotted campaign cannot be edited; copy it instead');
      await db.run('UPDATE crm_campaigns SET name=?, channel=?, subject=?, body=?, list_id=? WHERE id=?', [name, channel, subject, body, listId, k.id]);
      return { id: k.id };
    }
    const r = await db.run('INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, list_id, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, channel, subject, body, listId, scope.userId ?? null]);
    await activity(db, scope, 'campaign.created', r.insertId, name);
    return { id: r.insertId };
  });
}
// GHL lane 12 (294): "Resend to unopened" makes a campaign whose audience is the people the earlier send reached who never opened it.
async function unopenedOf(scope, originalId) {
  return q(`SELECT c.id, c.name, c.email, c.phone FROM crm_messages m
    JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id
    WHERE m.campaign_id=? AND m.workspace_id=? AND m.project_id=? AND m.status='sent' AND m.open_count=0 AND m.bounce_type=''
      AND c.merged_into_id IS NULL AND c.deleted_at IS NULL AND c.archived_at IS NULL
    GROUP BY c.id, c.name, c.email, c.phone ORDER BY c.id LIMIT 1000`, [originalId, scope.workspaceId, scope.projectId]);
}
async function audience(scope, k) {
  if (k.resend_of_id) return unopenedOf(scope, k.resend_of_id);
  const filters = k.list_id ? (await readSmartList(scope, k.list_id)).filters : {};
  return (await queryContacts(scope, filters, { limit: 1000 })).items;
}
export async function previewCampaign(scope, campaignId) {
  const k = await one('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(campaignId, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  const rows = [];
  for (const c of await audience(scope, k)) {
    const dest = normalizeAddress(k.channel, k.channel === 'email' ? c.email : c.phone);
    const why = await eligibility(reader, scope, c.id, k.channel, dest);
    rows.push({ contact_id: c.id, name: c.name, destination: dest, eligibility: why ? 'excluded' : 'eligible', reason: why || '' });
  }
  return { campaign: k, rows, eligible: rows.filter((r) => r.eligibility === 'eligible').length, excluded: rows.filter((r) => r.eligibility === 'excluded').length };
}
// Freezes the audience and prepares one draft per eligible recipient, once. Nothing is sent.
export async function snapshotCampaign(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the snapshot');
  const preview = await previewCampaign(scope, input.campaign_id);
  return tx(async (db) => {
    const k = await db.get('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? FOR UPDATE', [preview.campaign.id, scope.workspaceId]);
    if (k.status === 'snapshotted') return { id: k.id, already: true, eligible: Number((await db.get("SELECT COUNT(*) AS n FROM crm_campaign_recipients WHERE campaign_id=? AND eligibility='eligible'", [k.id])).n) };
    let drafts = 0;
    for (const r of preview.rows) {
      let messageId = null;
      if (r.eligibility === 'eligible') {
        let conv = await db.get('SELECT * FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=?', [scope.projectId, r.contact_id, k.channel]);
        if (!conv) { const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, r.contact_id, k.channel]); conv = { id: ins.insertId }; }
        const merged = await renderMergeFields(scope, k.body, r.contact_id);
        const body = Number(k.spintax) ? spin(merged, `c${k.id}:${r.contact_id}`) : merged;
        const subject = Number(k.spintax) ? spin(k.subject, `c${k.id}:${r.contact_id}:s`) : k.subject;
        const ins = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, campaign_id, created_by) VALUES (?,?,?,?,'outbound',?,?,?,'draft',?,?)",
          [scope.workspaceId, scope.projectId, conv.id, k.channel, r.destination, subject, body, k.id, scope.userId ?? null]);
        messageId = ins.insertId; drafts++;
        await touch(db, conv, messageId, `Draft: ${body}`);
      }
      await db.run('INSERT INTO crm_campaign_recipients (campaign_id, contact_id, workspace_id, project_id, destination, eligibility, reason, message_id) VALUES (?,?,?,?,?,?,?,?)', [k.id, r.contact_id, scope.workspaceId, scope.projectId, r.destination, r.eligibility, r.reason, messageId]);
    }
    await db.run("UPDATE crm_campaigns SET status='snapshotted', snapshot_at=CURRENT_TIMESTAMP(3) WHERE id=?", [k.id]);
    await activity(db, scope, 'campaign.snapshotted', k.id, `${drafts} draft(s), ${preview.excluded} excluded; nothing sent`);
    return { id: k.id, eligible: drafts, excluded: preview.excluded };
  });
}

// ---------- analytics ----------
export async function analytics(scope, days = 30) {
  const d = Math.min(365, Math.max(1, Number(days) || 30));
  const rows = await q(`SELECT direction, status, COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND project_id=? AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) GROUP BY direction, status`, [scope.workspaceId, scope.projectId, d]);
  const open = Number((await one("SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=? AND project_id=? AND status='open'", [scope.workspaceId, scope.projectId])).n);
  const unassigned = Number((await one("SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=? AND project_id=? AND status='open' AND assigned_to IS NULL", [scope.workspaceId, scope.projectId])).n);
  return { days: d, open, unassigned, byType: rows.map((r) => ({ direction: r.direction, status: r.status, count: Number(r.n) })) };
}
