// Inbound webhooks (JobNimbus batch 4, JN-223): the Zapier-equivalent way in. Each hook is a public URL
// POST /hooks/in/<32 hex> that accepts a JSON (or form) object up to 64 KB, rate-limited per hook and per IP.
// An `email` or `phone` field is matched to a contact of the hook's project; a contact is created only when the
// hook says create_contact. The request raises one `inbound_webhook` workflow event carrying the posted object as
// `data` (filter hook_id; a hook scoped to one workflow enrolls only that one). A post that names no contact still
// counts and is acknowledged, but enrolls nobody: workflows act on a contact or a job.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, createContact } from './store.js';
import { emitEvent } from './events.js';
import { withFlags } from '../context.js';
import { appendInbound } from './messaging.js'; // W2.1 GHL-049
import { isIngest, INGEST, normalizeIngest, raiseIngest } from './workflow-ingest.js'; // wave 2 lane 9: lead forms, tracking, custom triggers

export const TOKEN = /^[a-f0-9]{32}$/;
export const MAX_BODY = 65536;
const MAX_DATA = 60000;

export async function listHooks(scope) {
  return q(`SELECT h.id, h.token, h.name, h.workflow_id, w.name AS workflow_name, h.create_contact, h.append_message, h.active, h.received_count, h.last_received_at, h.created_at
    FROM crm_inbound_hooks h LEFT JOIN crm_workflows w ON w.id=h.workflow_id AND w.workspace_id=h.workspace_id
    WHERE h.workspace_id=? AND h.project_id=? ORDER BY h.id LIMIT 50`, [scope.workspaceId, scope.projectId]);
}
export async function createHook(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  let workflowId = null;
  if (input.workflow_id) {
    const w = await one('SELECT id FROM crm_workflows WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.workflow_id, 'Workflow'), scope.workspaceId, scope.projectId]);
    if (!w) fail(404, 'Workflow not found');
    workflowId = w.id;
  }
  const create = ['1', 'true', 'on', 1, true].includes(input.create_contact) ? 1 : 0;
  const append = ['1', 'true', 'on', 1, true].includes(input.append_message) ? 1 : 0; // W2.1 GHL-049: a posted "message" lands in the contact's thread
  return tx(async (db) => {
    const n = await db.get('SELECT COUNT(*) AS n FROM crm_inbound_hooks WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    if (Number(n.n) >= 20) fail(400, 'Use up to 20 inbound hooks per project');
    const token = crypto.randomBytes(16).toString('hex');
    const r = await db.run('INSERT INTO crm_inbound_hooks (token, workspace_id, project_id, name, workflow_id, create_contact, append_message, created_by) VALUES (?,?,?,?,?,?,?,?)', [token, scope.workspaceId, scope.projectId, name, workflowId, create, append, scope.userId ?? null]);
    await activity(db, scope, 'webhook.inbound.created', r.insertId, name);
    return { id: r.insertId, token };
  });
}
export async function setHook(scope, input) {
  const id = idOf(input.hook_id, 'Hook');
  const r = await q('UPDATE crm_inbound_hooks SET active=? WHERE id=? AND workspace_id=? AND project_id=?', [['1', 'true', 'on', 1, true].includes(input.active) ? 1 : 0, id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Hook not found');
  return { id };
}

export const emailOf = (v) => (typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim()) ? v.trim().toLowerCase().slice(0, 254) : '');
export const digitsOf = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\D/g, '').slice(-15) : '');

// Contact of the hook's project by email, else by phone digits (the last 10 must agree). Never a merged-away or
// soft-deleted one (BUG-057: a deleted contact keeps its phone, so a new post must not land on it).
export async function matchContact(db, scope, email, phone) {
  if (email) {
    const c = await db.get('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, email]);
    if (c) return c;
  }
  if (phone.length >= 7) {
    const tail = phone.slice(-4);
    const rows = await db.all('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND phone LIKE ? ORDER BY id LIMIT 50', [scope.workspaceId, scope.projectId, `%${tail}`]);
    return rows.find((c) => digitsOf(c.phone).slice(-10) === phone.slice(-10)) || null;
  }
  return null;
}

// One received post. Returns { status, body } for the route; never echoes storage errors.
export async function receive(token, body) {
  if (!TOKEN.test(String(token || ''))) return { status: 404, body: { error: 'not_found' } };
  const hook = await one('SELECT * FROM crm_inbound_hooks WHERE token=?', [token]);
  if (!hook || !hook.active) return { status: 404, body: { error: 'not_found' } };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: { error: 'Send a JSON object' } };
  const data = { ...body };
  delete data._csrf;
  const raw = JSON.stringify(data);
  const email = emailOf(data.email); const phone = digitsOf(data.phone);
  const scope = { workspaceId: hook.workspace_id, projectId: hook.project_id, userId: null };
  // Wave 2 lane 9: a post that names one of the INGEST triggers ("trigger": "video_tracking", "facebook_lead_form_submitted", ...)
  // raises that trigger instead of inbound_webhook, with a checked payload. A bad shape is a 400 before anything is stored.
  const ingestKind = isIngest(data.trigger) ? data.trigger : null;
  const ingested = ingestKind ? normalizeIngest(ingestKind, data) : null;
  const out = await withFlags({ actor: `hook:${hook.id}` }, () => tx(async (db) => {
    let contact = await matchContact(db, scope, email, phone);
    let created = false;
    if (!contact && (hook.create_contact || (ingestKind && INGEST[ingestKind].createsContact)) && (email || phone)) {
      const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim().slice(0, 160) : (email || phone);
      contact = await createContact(db, scope, { name, email, phone: typeof data.phone === 'string' ? data.phone.slice(0, 40) : phone, source: 'webhook' });
      created = true;
    }
    await db.run('UPDATE crm_inbound_hooks SET received_count=received_count+1, last_received_at=NOW() WHERE id=?', [hook.id]);
    const payload = ingestKind ? { hook_id: hook.id, email, phone, ...ingested } : { hook_id: hook.id, email, phone, data: raw.length <= MAX_DATA ? data : { truncated: true } };
    if (hook.workflow_id) payload.scope_workflow_id = hook.workflow_id;
    const event = ingestKind ? await raiseIngest(db, scope, ingestKind, contact ? contact.id : null, payload, { hookId: hook.id }) : await emitEvent(db, scope, 'inbound_webhook', contact ? contact.id : null, payload);
    return { status: 200, body: { received: true, contact_id: contact ? contact.id : null, contact_created: created, event, note: contact ? undefined : 'No contact matched (send email or phone); nothing enrolled.' } };
  }));
  // W2.1 GHL-049: a hook that appends messages adds the posted text to the matched contact's thread (channel email when an email was
  // posted, else sms), as an inbound message from "inbound webhook <hook name>". Nothing is sent; this only records.
  if (hook.append_message && out.status === 200 && out.body.contact_id && typeof data.message === 'string' && data.message.trim()) {
    const channel = ['email', 'sms', 'whatsapp'].includes(data.channel) ? data.channel : (email ? 'email' : 'sms');
    try {
      const added = await appendInbound(scope, { contact_id: out.body.contact_id, channel, body: data.message.slice(0, 10000), subject: typeof data.subject === 'string' ? data.subject.slice(0, 200) : '', source_type: 'webhook', source_name: hook.name });
      out.body.message_id = added.id; out.body.conversation_id = added.conversation_id;
    } catch (e) { if (!e.crm) throw e; out.body.message_error = e.message; }
  }
  return out;
}
