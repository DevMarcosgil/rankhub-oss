// src/memberships/mail.js - the only way the memberships area writes a message to a person: a DRAFT in the contact's email conversation,
// stored as status 'blocked' with the reason sending is off, exactly like the workflow "Draft email" step (src/crm/workflows.js).
// Nothing here sends. A person releases a draft from Conversations, and the send gates (consent, DND, the workspace switch) apply there.
import { normalizeAddress, sendingStatus } from '../crm/messaging.js';

export async function draftEmail(db, scope, contactId, { subject, body }) {
  if (contactId == null) return { drafted: false, reason: 'no contact' };
  const c = await db.get('SELECT id, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [contactId, scope.workspaceId, scope.projectId]);
  if (!c) return { drafted: false, reason: 'no contact' };
  const to = normalizeAddress('email', c.email);
  let conv = await db.get('SELECT id FROM crm_conversations WHERE project_id=? AND workspace_id=? AND contact_id=? AND channel=?', [scope.projectId, scope.workspaceId, c.id, 'email']);
  if (!conv) {
    const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, 'email']);
    conv = { id: ins.insertId };
  }
  const reason = sendingStatus().reason;
  const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason) VALUES (?,?,?,?,'outbound',?,?,?,'blocked',?)",
    [scope.workspaceId, scope.projectId, conv.id, 'email', to, String(subject).slice(0, 200), String(body).slice(0, 10000), reason.slice(0, 200)]);
  await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [m.insertId, `Draft: ${subject}`.slice(0, 200), conv.id, scope.workspaceId]);
  return { drafted: true, message_id: Number(m.insertId), to };
}
