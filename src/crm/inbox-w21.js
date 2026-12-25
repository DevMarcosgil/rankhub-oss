// Conversations inbox, W2.1 (GHL parity): attachments and signed upload links, bulk actions, followers, snippet folders,
// team chat, held (flagged) website-chat messages and widget insights. Every read and write is scoped by workspace_id and
// project_id; a login limited to "my contacts and deals only" (crm.assigned_only) only reaches the conversations of its own
// contacts. Sending is never done here: drafts, rows and files only.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { contactOwnSql, requireContactOwn } from '../field/job-access.js';
import * as files from '../field/files.js';
import { notify } from './notifications.js';
import {
  cleanBulk, attachmentError, ATTACH_LIMITS, signLink, verifyLink, MAX_FOLDERS, canEditSnippet, snippetVisible,
  pairKey, cleanChatBody, cleanMemberIds, MAX_GROUP_MEMBERS,
} from './inbox-rules-w21.js';

const flag = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);
const isAdmin = (scope) => scope.role === 'owner' || scope.role === 'admin';
const reader = { all: q, get: one, run: q };
const secret = () => config.sessionSecret || 'dev-secret-not-for-production';
const appUrl = () => String(config.appUrl || '').replace(/\/+$/, '');

// ---------- attachments ----------
const BLOCKED_EXT = new Set(['html', 'md']); // the Jobs lane allows these for templates; a message never carries them
// uploads: file parts from a multipart form ({ upload, filename, mimetype, buffer }). Returns stored descriptors; throws 400/413.
export async function storeUploads(scope, channel, uploads) {
  const list = (Array.isArray(uploads) ? uploads : [uploads]).filter((u) => files.isUpload(u) && u.buffer.length > 0); // an empty file input still sends a part; it is not an attachment
  if (!list.length) return [];
  const why = attachmentError(channel, list.map((u) => ({ name: u.filename, size: u.buffer.length })));
  if (why) fail(400, why);
  const out = [];
  for (const u of list) {
    const name = files.safeName(u.filename, 'attachment');
    const { ext, mime } = files.typeOf(name, u.mimetype);
    if (BLOCKED_EXT.has(ext)) fail(400, `${name}: this file type cannot be attached to a message`);
    const put = await files.putBytes(scope, u.buffer);
    out.push({ name, mime, size_bytes: put.size_bytes, storage_key: put.storage_key });
  }
  return out;
}
export async function attachStored(db, scope, messageId, stored, channel) {
  for (const f of stored) {
    await db.run("INSERT INTO crm_message_files (workspace_id, project_id, message_id, name, mime, size_bytes, storage_key, status, channel, created_by) VALUES (?,?,?,?,?,?,?,'ready',?,?)",
      [scope.workspaceId, scope.projectId, messageId, f.name, f.mime, f.size_bytes, f.storage_key, channel, scope.userId ?? null]);
  }
}
// Files uploaded earlier through the signed-link API (status ready, not yet on a message) join this message. Returns the rows used.
export async function attachReady(db, scope, messageId, ids, channel) {
  const want = [...new Set((Array.isArray(ids) ? ids : String(ids ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 20);
  if (!want.length) return [];
  const rows = await db.all(`SELECT * FROM crm_message_files WHERE workspace_id=? AND project_id=? AND status='ready' AND message_id IS NULL AND template_id IS NULL AND created_by <=> ? AND id IN (${want.map(() => '?').join(',')}) FOR UPDATE`,
    [scope.workspaceId, scope.projectId, scope.userId ?? null, ...want]);
  if (rows.length !== want.length) fail(404, 'An attachment was not found. Upload it again.');
  const why = attachmentError(channel, rows.map((r) => ({ name: r.name, size: r.size_bytes })));
  if (why) fail(400, why);
  await db.run(`UPDATE crm_message_files SET message_id=?, channel=? WHERE workspace_id=? AND id IN (${want.map(() => '?').join(',')})`, [messageId, channel, scope.workspaceId, ...want]);
  return rows;
}
export async function filesOfMessages(scope, messageIds) {
  const ids = [...new Set(messageIds.map(Number).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await q(`SELECT id, message_id, name, mime, size_bytes FROM crm_message_files WHERE workspace_id=? AND project_id=? AND status='ready' AND message_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, [scope.workspaceId, scope.projectId, ...ids]);
  const m = new Map();
  for (const r of rows) { if (!m.has(Number(r.message_id))) m.set(Number(r.message_id), []); m.get(Number(r.message_id)).push({ id: Number(r.id), name: r.name, mime: r.mime, size_bytes: Number(r.size_bytes), inline: files.canInline(r.mime) }); }
  return m;
}
// A signed-in person downloads a file of a conversation they may see.
export async function openMessageFile(scope, fileId) {
  const f = await one('SELECT * FROM crm_message_files WHERE id=? AND workspace_id=? AND project_id=? AND status=\'ready\'', [idOf(fileId, 'File'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'File not found');
  if (f.message_id) {
    const m = await one('SELECT v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.workspace_id=?', [f.message_id, scope.workspaceId]);
    if (!m) fail(404, 'File not found');
    await requireContactOwn(scope, m.contact_id, reader, 'File not found');
  } else if (f.template_id) {
    const t = await one('SELECT shared, owner_id FROM crm_message_templates WHERE id=? AND workspace_id=?', [f.template_id, scope.workspaceId]);
    if (!t || !snippetVisible(t, scope.userId, scope.role)) fail(404, 'File not found');
  } else if (Number(f.created_by) !== Number(scope.userId)) fail(404, 'File not found');
  const bytes = await files.readLocal(f.storage_key);
  if (!bytes) fail(404, 'The file is not in local storage any more');
  return { name: f.name, mime: f.mime, bytes };
}
// Texts and WhatsApp send a link to the file: signed, public, valid for 30 days, for that one file only.
export const PUBLIC_FILE_DAYS = 30;
export function publicFileUrl(fileId, nowMs = Date.now()) {
  return `${appUrl()}/cf/${signLink(secret(), 'dl', fileId, Math.floor(nowMs / 1000) + PUBLIC_FILE_DAYS * 86400)}`;
}
export async function openPublicFile(token) {
  const v = verifyLink(secret(), 'dl', token);
  if (!v.ok) return { status: v.status };
  const f = await one("SELECT name, mime, storage_key FROM crm_message_files WHERE id=? AND workspace_id>0 AND status='ready' AND message_id IS NOT NULL", [v.id]);
  const bytes = f ? await files.readLocal(f.storage_key) : null;
  return bytes ? { status: 200, name: f.name, mime: f.mime, bytes } : { status: 404 };
}
export async function emailAttachments(workspaceId, messageId) {
  const rows = await q("SELECT name, mime, storage_key FROM crm_message_files WHERE workspace_id=? AND message_id=? AND status='ready' ORDER BY id LIMIT 20", [workspaceId, messageId]);
  const out = [];
  for (const r of rows) { const bytes = await files.readLocal(r.storage_key); if (bytes) out.push({ filename: r.name, content: bytes, contentType: r.mime }); }
  return out;
}

// ---------- signed upload links for API clients (D-A2-051): initiate, PUT the bytes, complete ----------
export const UPLOAD_LINK_MINUTES = 15;
export async function startUpload(scope, input) {
  const channel = ['email', 'sms', 'whatsapp'].includes(input.channel) ? input.channel : fail(400, 'channel is email, sms or whatsapp');
  const name = files.safeName(str(input.filename, { max: 200, min: 1, label: 'filename' }), 'attachment');
  const size = Number(input.size);
  if (!Number.isSafeInteger(size) || size <= 0) fail(400, 'size is the file size in bytes');
  const why = attachmentError(channel, [{ name, size }]);
  if (why) fail(400, why);
  if (size > files.maxBytes()) fail(413, `The file is larger than ${config.files.maxMb} MB`);
  const { ext, mime } = files.typeOf(name, input.mime);
  if (BLOCKED_EXT.has(ext)) fail(400, `${name}: this file type cannot be attached to a message`);
  const r = await q("INSERT INTO crm_message_files (workspace_id, project_id, name, mime, size_bytes, status, channel, created_by) VALUES (?,?,?,?,?,'pending',?,?)", [scope.workspaceId, scope.projectId, name, mime, size, channel, scope.userId ?? null]);
  const exp = Math.floor(Date.now() / 1000) + UPLOAD_LINK_MINUTES * 60;
  const token = signLink(secret(), 'up', Number(r.insertId), exp);
  return { upload_id: Number(r.insertId), upload_url: `${appUrl()}/api/v1/conversations/upload/${token}`, method: 'PUT', content_type: 'application/octet-stream', max_bytes: size, expires_at: new Date(exp * 1000).toISOString(), limits: ATTACH_LIMITS[channel] };
}
// Public: the signed token is the credential. Bytes must not exceed the size promised at initiate.
export async function receiveUpload(token, buffer) {
  const v = verifyLink(secret(), 'up', token);
  if (!v.ok) return { status: v.status, body: { error: v.status === 410 ? 'link_expired' : 'invalid_link' } };
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { status: 400, body: { error: 'empty_upload' } };
  const f = await one("SELECT * FROM crm_message_files WHERE id=? AND workspace_id>0 AND status='pending'", [v.id]);
  if (!f) return { status: 404, body: { error: 'not_found' } };
  if (buffer.length > Number(f.size_bytes)) return { status: 413, body: { error: 'larger_than_announced', message: 'Send no more bytes than the size you announced.' } };
  const put = await files.putBytes({ workspaceId: f.workspace_id, projectId: f.project_id }, buffer);
  await q("UPDATE crm_message_files SET storage_key=?, size_bytes=?, status='uploaded' WHERE id=? AND workspace_id=? AND status='pending'", [put.storage_key, put.size_bytes, f.id, f.workspace_id]);
  return { status: 200, body: { uploaded: true, upload_id: Number(f.id), size_bytes: put.size_bytes } };
}
export async function completeUpload(scope, input) {
  const id = idOf(input.upload_id, 'upload_id');
  return tx(async (db) => {
    const f = await db.get('SELECT * FROM crm_message_files WHERE id=? AND workspace_id=? AND project_id=? AND created_by <=> ? FOR UPDATE', [id, scope.workspaceId, scope.projectId, scope.userId ?? null]);
    if (!f) fail(404, 'Upload not found');
    if (f.status === 'ready') return { upload_id: id, status: 'ready', name: f.name, size_bytes: Number(f.size_bytes) };
    if (f.status !== 'uploaded') fail(409, 'Send the bytes to the upload link first');
    await db.run("UPDATE crm_message_files SET status='ready' WHERE id=? AND workspace_id=?", [id, scope.workspaceId]);
    return { upload_id: id, status: 'ready', name: f.name, size_bytes: Number(f.size_bytes) };
  });
}

// ---------- bulk actions on the list (GHL-039) ----------
export async function bulkConversations(scope, input) {
  const c = cleanBulk(input);
  if (c.error) fail(400, c.error);
  const { op, ids, assignee } = c.value;
  if ((op === 'delete' || op === 'restore') && !isAdmin(scope)) fail(403, 'Only an owner or admin can delete or restore conversations');
  const mine = await contactOwnSql(scope, 'c');
  return tx(async (db) => {
    const rows = await db.all(`SELECT v.id, v.last_message_id FROM crm_conversations v JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id
      WHERE v.workspace_id=? AND v.project_id=? AND v.id IN (${ids.map(() => '?').join(',')})${mine.sql} FOR UPDATE`, [scope.workspaceId, scope.projectId, ...ids, ...mine.args]);
    if (!rows.length) fail(404, 'Conversation not found');
    const found = rows.map((r) => Number(r.id));
    const inList = found.map(() => '?').join(',');
    if (op === 'read' || op === 'unread') {
      for (const r of rows) {
        await db.run('INSERT INTO crm_conversation_reads (conversation_id, user_id, workspace_id, project_id, last_read_id) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE last_read_id=VALUES(last_read_id)',
          [r.id, scope.userId ?? 0, scope.workspaceId, scope.projectId, op === 'read' ? Number(r.last_message_id) : 0]);
      }
    } else if (op === 'assign') {
      if (assignee != null && !await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [assignee, scope.workspaceId])) fail(400, 'Assignee must belong to this workspace');
      await db.run(`UPDATE crm_conversations SET assigned_to=? WHERE workspace_id=? AND id IN (${inList})`, [assignee, scope.workspaceId, ...found]);
    } else if (op === 'close' || op === 'reopen') {
      await db.run(`UPDATE crm_conversations SET status=? WHERE workspace_id=? AND id IN (${inList})`, [op === 'close' ? 'closed' : 'open', scope.workspaceId, ...found]);
    } else if (op === 'delete') {
      await db.run(`UPDATE crm_conversations SET deleted_at=CURRENT_TIMESTAMP WHERE workspace_id=? AND id IN (${inList})`, [scope.workspaceId, ...found]);
    } else if (op === 'restore') {
      await db.run(`UPDATE crm_conversations SET deleted_at=NULL WHERE workspace_id=? AND id IN (${inList})`, [scope.workspaceId, ...found]);
    } else if (op === 'follow') {
      for (const id of found) await db.run('INSERT IGNORE INTO crm_conversation_followers (conversation_id, user_id, workspace_id, project_id) VALUES (?,?,?,?)', [id, scope.userId ?? 0, scope.workspaceId, scope.projectId]);
    } else if (op === 'unfollow') {
      await db.run(`DELETE FROM crm_conversation_followers WHERE workspace_id=? AND user_id=? AND conversation_id IN (${inList})`, [scope.workspaceId, scope.userId ?? 0, ...found]);
    }
    await activity(db, scope, 'conversation.bulk', null, `${op}: ${found.length} conversation(s)`);
    return { op, changed: found.length, skipped: ids.length - found.length };
  });
}
export async function setFollow(scope, input) {
  return bulkConversations(scope, { op: flag(input.follow) ? 'follow' : 'unfollow', ids: [input.conversation_id] });
}
export async function followersOf(scope, conversationId) {
  return q('SELECT u.id, COALESCE(u.name, u.email) AS name FROM crm_conversation_followers f JOIN users u ON u.id=f.user_id AND u.workspace_id=f.workspace_id WHERE f.workspace_id=? AND f.project_id=? AND f.conversation_id=? ORDER BY u.id LIMIT 50', [scope.workspaceId, scope.projectId, conversationId]);
}
export async function recordMentions(db, scope, conv, messageId, userIds) {
  for (const uid of userIds) {
    await db.run('INSERT IGNORE INTO crm_message_mentions (message_id, user_id, conversation_id, workspace_id, project_id) VALUES (?,?,?,?,?)', [messageId, uid, conv.id, scope.workspaceId, scope.projectId]);
    await db.run('INSERT IGNORE INTO crm_conversation_followers (conversation_id, user_id, workspace_id, project_id) VALUES (?,?,?,?)', [conv.id, uid, scope.workspaceId, scope.projectId]); // a mention follows the thread
  }
}

// ---------- snippet folders (F-127) ----------
export async function listFolders(scope) {
  return q('SELECT f.id, f.name, (SELECT COUNT(*) FROM crm_message_templates t WHERE t.folder_id=f.id AND t.workspace_id=f.workspace_id) AS snippets FROM crm_snippet_folders f WHERE f.workspace_id=? AND f.project_id=? ORDER BY f.name LIMIT 100', [scope.workspaceId, scope.projectId]);
}
export async function saveFolder(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Folder name' });
  return tx(async (db) => {
    if (input.folder_id) {
      const f = await db.get('SELECT id FROM crm_snippet_folders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.folder_id, 'Folder'), scope.workspaceId, scope.projectId]);
      if (!f) fail(404, 'Folder not found');
      if (await db.get('SELECT id FROM crm_snippet_folders WHERE project_id=? AND name=? AND id<>?', [scope.projectId, name, f.id])) fail(409, 'A folder with that name already exists');
      await db.run('UPDATE crm_snippet_folders SET name=? WHERE id=? AND workspace_id=?', [name, f.id, scope.workspaceId]);
      return { id: f.id };
    }
    if (await db.get('SELECT id FROM crm_snippet_folders WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, 'A folder with that name already exists');
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_snippet_folders WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= MAX_FOLDERS) fail(400, `Keep up to ${MAX_FOLDERS} folders`);
    const r = await db.run('INSERT INTO crm_snippet_folders (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, scope.userId ?? null]);
    await activity(db, scope, 'snippet_folder.created', r.insertId, name);
    return { id: r.insertId };
  });
}
// Deleting a folder keeps its snippets: they move to "no folder".
export async function deleteFolder(scope, input) {
  return tx(async (db) => {
    const f = await db.get('SELECT id FROM crm_snippet_folders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.folder_id, 'Folder'), scope.workspaceId, scope.projectId]);
    if (!f) fail(404, 'Folder not found');
    await db.run('UPDATE crm_message_templates SET folder_id=NULL WHERE folder_id=? AND workspace_id=?', [f.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_snippet_folders WHERE id=? AND workspace_id=?', [f.id, scope.workspaceId]);
    return { deleted: true };
  });
}
export async function checkFolder(db, scope, folderId) {
  if (folderId === '' || folderId == null) return null;
  const f = await db.get('SELECT id FROM crm_snippet_folders WHERE id=? AND workspace_id=? AND project_id=?', [idOf(folderId, 'Folder'), scope.workspaceId, scope.projectId]);
  if (!f) fail(400, 'Folder not found');
  return Number(f.id);
}
export { canEditSnippet, snippetVisible };
// Files a snippet carries (pictures or a PDF to send with it): uploaded with the snippet form, listed by id on the snippet.
export async function attachToSnippet(db, scope, templateId, stored) {
  for (const f of stored) {
    await db.run("INSERT INTO crm_message_files (workspace_id, project_id, template_id, name, mime, size_bytes, storage_key, status, channel, created_by) VALUES (?,?,?,?,?,?,?,'ready','',?)",
      [scope.workspaceId, scope.projectId, templateId, f.name, f.mime, f.size_bytes, f.storage_key, scope.userId ?? null]);
  }
}
export async function snippetFiles(scope, templateId) {
  return q("SELECT id, name, mime, size_bytes, storage_key FROM crm_message_files WHERE workspace_id=? AND project_id=? AND template_id=? AND status='ready' ORDER BY id", [scope.workspaceId, scope.projectId, templateId]);
}
// Copies a snippet's files onto a message (the bytes are shared; only the row is new).
export async function copySnippetFiles(db, scope, templateId, messageId, channel) {
  const rows = await db.all("SELECT name, mime, size_bytes, storage_key FROM crm_message_files WHERE workspace_id=? AND project_id=? AND template_id=? AND status='ready' ORDER BY id", [scope.workspaceId, scope.projectId, templateId]);
  const why = attachmentError(channel, rows.map((r) => ({ name: r.name, size: r.size_bytes })));
  if (why) return { copied: 0, skipped: why };
  await attachStored(db, scope, messageId, rows, channel);
  return { copied: rows.length };
}

// ---------- team chat (GHL-038) ----------
const activeUser = (db, workspaceId, id) => db.get('SELECT id, COALESCE(name, email) AS name FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [id, workspaceId]);
const chatUrl = (scope, chatId) => `/crm/conversations?project=${scope.projectId}&tab=team&chat=${chatId}`;
async function memberChat(db, scope, chatId, lock = false) {
  const c = await db.get(`SELECT c.* FROM crm_team_chats c JOIN crm_team_chat_members m ON m.chat_id=c.id AND m.workspace_id=c.workspace_id AND m.user_id=?
    WHERE c.id=? AND c.workspace_id=? AND c.project_id=?${lock ? ' FOR UPDATE' : ''}`, [scope.userId ?? 0, idOf(chatId, 'Chat'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Chat not found');
  return c;
}
export async function teammates(scope) {
  return q('SELECT id, COALESCE(name, email) AS name FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id<>? ORDER BY name LIMIT 100', [scope.workspaceId, scope.userId ?? 0]);
}
export async function listChats(scope) {
  const rows = await q(`SELECT c.*, (c.last_message_id > m.last_read_id) AS unread FROM crm_team_chats c JOIN crm_team_chat_members m ON m.chat_id=c.id AND m.workspace_id=c.workspace_id AND m.user_id=?
    WHERE c.workspace_id=? AND c.project_id=? ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC LIMIT 100`, [scope.userId ?? 0, scope.workspaceId, scope.projectId]);
  if (!rows.length) return [];
  const mem = await q(`SELECT m.chat_id, u.id, COALESCE(u.name, u.email) AS name FROM crm_team_chat_members m JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND m.chat_id IN (${rows.map(() => '?').join(',')}) ORDER BY u.id`, [scope.workspaceId, ...rows.map((r) => r.id)]);
  return rows.map((r) => {
    const members = mem.filter((m) => Number(m.chat_id) === Number(r.id)).map((m) => ({ id: m.id, name: m.name }));
    const others = members.filter((m) => Number(m.id) !== Number(scope.userId));
    return { id: Number(r.id), kind: r.kind, title: r.kind === 'direct' ? (others[0]?.name || 'Teammate') : r.name, members, unread: !!Number(r.unread), last_preview: r.last_preview, last_message_at: r.last_message_at, created_by: r.created_by };
  });
}
export async function openDirect(scope, input) {
  const other = idOf(input.user_id, 'Teammate');
  if (other === Number(scope.userId)) fail(400, 'Pick a teammate');
  const key = pairKey(scope.userId, other);
  return tx(async (db) => {
    if (!await activeUser(db, scope.workspaceId, other)) fail(404, 'Teammate not found');
    const have = await db.get('SELECT id FROM crm_team_chats WHERE project_id=? AND pair_key=? AND workspace_id=?', [scope.projectId, key, scope.workspaceId]);
    if (have) return { id: Number(have.id), existed: true };
    const r = await db.run("INSERT INTO crm_team_chats (workspace_id, project_id, kind, pair_key, created_by) VALUES (?,?,'direct',?,?)", [scope.workspaceId, scope.projectId, key, scope.userId ?? null]);
    for (const uid of [Number(scope.userId), other]) await db.run('INSERT INTO crm_team_chat_members (chat_id, user_id, workspace_id) VALUES (?,?,?)', [r.insertId, uid, scope.workspaceId]);
    return { id: Number(r.insertId), existed: false };
  });
}
export async function createGroup(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Group name' });
  const m = cleanMemberIds(input.member_ids, scope.userId);
  if (m.error) fail(400, m.error);
  return tx(async (db) => {
    for (const uid of m.value) if (!await activeUser(db, scope.workspaceId, uid)) fail(404, 'Teammate not found');
    const r = await db.run("INSERT INTO crm_team_chats (workspace_id, project_id, kind, name, created_by) VALUES (?,?,'group',?,?)", [scope.workspaceId, scope.projectId, name, scope.userId ?? null]);
    for (const uid of [Number(scope.userId), ...m.value]) await db.run('INSERT INTO crm_team_chat_members (chat_id, user_id, workspace_id) VALUES (?,?,?)', [r.insertId, uid, scope.workspaceId]);
    await activity(db, scope, 'team_chat.created', r.insertId, name);
    return { id: Number(r.insertId) };
  });
}
// Only the person who made a group, or an owner or admin, adds people. Anyone can leave. A direct chat has exactly two people.
export async function addChatMember(scope, input) {
  return tx(async (db) => {
    const c = await memberChat(db, scope, input.chat_id, true);
    if (c.kind !== 'group') fail(400, 'A direct chat has two people');
    if (Number(c.created_by) !== Number(scope.userId) && !isAdmin(scope)) fail(403, 'Only the person who made the group, or an admin, can add people');
    const uid = idOf(input.user_id, 'Teammate');
    if (!await activeUser(db, scope.workspaceId, uid)) fail(404, 'Teammate not found');
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_team_chat_members WHERE chat_id=? AND workspace_id=?', [c.id, scope.workspaceId])).n) >= MAX_GROUP_MEMBERS) fail(400, `A group holds up to ${MAX_GROUP_MEMBERS} people`);
    await db.run('INSERT IGNORE INTO crm_team_chat_members (chat_id, user_id, workspace_id) VALUES (?,?,?)', [c.id, uid, scope.workspaceId]);
    return { id: Number(c.id) };
  });
}
export async function leaveChat(scope, input) {
  return tx(async (db) => {
    const c = await memberChat(db, scope, input.chat_id, true);
    if (c.kind !== 'group') fail(400, 'You cannot leave a direct chat');
    await db.run('DELETE FROM crm_team_chat_members WHERE chat_id=? AND user_id=? AND workspace_id=?', [c.id, scope.userId, scope.workspaceId]);
    return { left: true };
  });
}
export async function readChat(scope, chatId, { markRead = true } = {}) {
  const chat = await memberChat(reader, scope, chatId);
  const messages = await q('SELECT m.id, m.user_id, m.body, m.created_at, COALESCE(u.name, u.email) AS author FROM crm_team_chat_messages m LEFT JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.chat_id=? ORDER BY m.id DESC LIMIT 200', [scope.workspaceId, chat.id]);
  messages.reverse();
  if (markRead && chat.last_message_id) await q('UPDATE crm_team_chat_members SET last_read_id=GREATEST(last_read_id, ?) WHERE chat_id=? AND user_id=? AND workspace_id=?', [chat.last_message_id, chat.id, scope.userId, scope.workspaceId]);
  const members = await q('SELECT u.id, COALESCE(u.name, u.email) AS name FROM crm_team_chat_members m JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.chat_id=? ORDER BY u.id', [scope.workspaceId, chat.id]);
  return { chat: { id: Number(chat.id), kind: chat.kind, name: chat.name, created_by: chat.created_by }, members, messages };
}
export async function sendChatMessage(scope, input) {
  if (scope.role === 'viewer') fail(403, 'Viewers can read chats but not write');
  const body = cleanChatBody(input.body);
  if (body.error) fail(400, body.error);
  return tx(async (db) => {
    const c = await memberChat(db, scope, input.chat_id, true);
    const r = await db.run('INSERT INTO crm_team_chat_messages (chat_id, workspace_id, project_id, user_id, body) VALUES (?,?,?,?,?)', [c.id, scope.workspaceId, scope.projectId, scope.userId ?? null, body.value]);
    await db.run('UPDATE crm_team_chats SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [r.insertId, body.value.replace(/\s+/g, ' ').slice(0, 200), c.id, scope.workspaceId]);
    await db.run('UPDATE crm_team_chat_members SET last_read_id=? WHERE chat_id=? AND user_id=? AND workspace_id=?', [r.insertId, c.id, scope.userId, scope.workspaceId]);
    const others = (await db.all('SELECT user_id FROM crm_team_chat_members WHERE chat_id=? AND workspace_id=? AND user_id<>?', [c.id, scope.workspaceId, scope.userId ?? 0])).map((x) => x.user_id);
    const me = await db.get('SELECT COALESCE(name, email) AS name FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
    await notify(scope, others, { kind: 'message_received', title: `Team chat from ${me?.name || 'a teammate'}`, body: body.value.slice(0, 300), url: chatUrl(scope, c.id) }, { db });
    return { id: Number(r.insertId) };
  });
}
export async function chatUnreadCount(scope) {
  const r = await one('SELECT COUNT(*) AS n FROM crm_team_chats c JOIN crm_team_chat_members m ON m.chat_id=c.id AND m.workspace_id=c.workspace_id AND m.user_id=? WHERE c.workspace_id=? AND c.project_id=? AND c.last_message_id > m.last_read_id', [scope.userId ?? 0, scope.workspaceId, scope.projectId]);
  return Number(r?.n || 0);
}

// ---------- held website-chat messages (D-A2-077) ----------
export async function listFlagged(scope, status = 'pending') {
  return q("SELECT f.id, f.widget_id, w.name AS widget_name, f.reason, f.name, f.email, f.phone, f.body, f.page, f.status, f.created_at FROM crm_chat_flagged f JOIN crm_chat_widgets w ON w.id=f.widget_id AND w.workspace_id=f.workspace_id WHERE f.workspace_id=? AND f.project_id=? AND f.status=? ORDER BY f.id DESC LIMIT 200", [scope.workspaceId, scope.projectId, status === 'pending' ? 'pending' : status === 'released' ? 'released' : 'dismissed']);
}
export async function flaggedRows(scope, input) {
  const ids = [...new Set((Array.isArray(input.ids) ? input.ids : String(input.ids ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  const reason = ['honeypot', 'links', 'surge'].includes(input.reason) ? input.reason : '';
  if (!ids.length && !reason) fail(400, 'Tick the messages, or choose a reason to release them all');
  const where = ['workspace_id=?', 'project_id=?', "status='pending'"]; const args = [scope.workspaceId, scope.projectId];
  if (ids.length) { where.push(`id IN (${ids.map(() => '?').join(',')})`); args.push(...ids); }
  if (reason) { where.push('reason=?'); args.push(reason); }
  return q(`SELECT * FROM crm_chat_flagged WHERE ${where.join(' AND ')} ORDER BY id LIMIT 200`, args);
}
export async function markFlagged(scope, ids, status) {
  if (!ids.length) return;
  await q(`UPDATE crm_chat_flagged SET status=?, handled_by=?, handled_at=CURRENT_TIMESTAMP(3) WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [status, scope.userId ?? null, scope.workspaceId, scope.projectId, ...ids]);
}

// ---------- widget insights (GHL-33) ----------
// rows: one per chat started in the window: { widget_id, first_in, first_out } (times as Date or string; null when none).
export function summarizeChats(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = Number(r.widget_id);
    const s = by.get(k) || { chats: 0, answered: 0, total_seconds: 0, timed: 0 };
    s.chats += 1;
    if (r.first_out) {
      s.answered += 1;
      const a = new Date(r.first_in).getTime(); const b = new Date(r.first_out).getTime();
      if (Number.isFinite(a) && Number.isFinite(b) && b >= a) { s.total_seconds += (b - a) / 1000; s.timed += 1; }
    }
    by.set(k, s);
  }
  return by;
}
export async function widgetInsights(scope, days = 30) {
  const d = Math.min(365, Math.max(1, Number(days) || 30));
  const widgets = await q('SELECT id, name, enabled FROM crm_chat_widgets WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 20', [scope.workspaceId, scope.projectId]);
  if (!widgets.length) return { days: d, widgets: [] };
  const ev = await q("SELECT widget_id, kind, COUNT(*) AS n FROM crm_chat_events WHERE workspace_id=? AND project_id=? AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) GROUP BY widget_id, kind", [scope.workspaceId, scope.projectId, d]);
  const vis = await q("SELECT widget_id, conversation_id FROM crm_chat_visitors WHERE workspace_id=? AND project_id=? AND conversation_id IS NOT NULL AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) LIMIT 5000", [scope.workspaceId, scope.projectId, d]);
  let timing = [];
  if (vis.length) {
    const convIds = vis.map((v) => Number(v.conversation_id));
    const msgs = await q(`SELECT conversation_id, MIN(CASE WHEN direction='inbound' THEN created_at END) AS first_in, MIN(CASE WHEN direction='outbound' AND status='sent' THEN created_at END) AS first_out
      FROM crm_messages WHERE workspace_id=? AND project_id=? AND conversation_id IN (${convIds.map(() => '?').join(',')}) GROUP BY conversation_id`, [scope.workspaceId, scope.projectId, ...convIds]);
    const byConv = new Map(msgs.map((m) => [Number(m.conversation_id), m]));
    timing = vis.map((v) => ({ widget_id: v.widget_id, first_in: byConv.get(Number(v.conversation_id))?.first_in, first_out: byConv.get(Number(v.conversation_id))?.first_out }));
  }
  const sum = summarizeChats(timing);
  const held = await q("SELECT widget_id, COUNT(*) AS n FROM crm_chat_flagged WHERE workspace_id=? AND project_id=? AND status='pending' GROUP BY widget_id", [scope.workspaceId, scope.projectId]);
  return {
    days: d,
    widgets: widgets.map((w) => {
      const n = (kind) => Number(ev.find((e) => Number(e.widget_id) === Number(w.id) && e.kind === kind)?.n || 0);
      const s = sum.get(Number(w.id)) || { chats: 0, answered: 0, total_seconds: 0, timed: 0 };
      return { id: Number(w.id), name: w.name, enabled: !!w.enabled, loads: n('load'), opens: n('open'), forms: n('form'), chats: s.chats, answered: s.answered, avg_response_seconds: s.timed ? Math.round(s.total_seconds / s.timed) : null, held: Number(held.find((h) => Number(h.widget_id) === Number(w.id))?.n || 0) };
    }),
  };
}
