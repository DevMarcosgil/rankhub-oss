// Never-contacted (KW Wave 1, F2): the contacts nobody has reached yet, as a
// built-in smart list and a worklist. A contact counts as CONTACTED when any
// real touch exists:
//   - a message on one of their conversations (inbound, or outbound that
//     actually left: drafts, blocked and failed sends do not count),
//   - a logged call (crm_call_logs),
//   - an appointment (crm_appointments),
//   - a worklist disposition recorded from this list (activity rows below).
// Record-keeping activity (contact.created, contact.updated, tags, merges)
// is NOT a touch — every contact has a contact.created row, so counting
// activity wholesale would empty the list. The worklist actions each write
// one of the disposition activity rows, so a worked contact leaves the list
// and the count drops by exactly one.
import { q, one } from '../db.js';
import { activity, fail, tx } from './store.js';
import * as calls from './calls.js';
import { openConversation, saveDraft } from './messaging.js';

export const NEVER_CONTACTED_LIST_ID = 'never-contacted';
export const WORKLIST_ACTIVITY = {
  call: 'contact.worklist_call',
  text: 'contact.worklist_text',
  skip: 'contact.worklist_skip',
  contacted: 'contact.marked_contacted',
};
const DISPOSITIONS = Object.values(WORKLIST_ACTIVITY);

// SQL fragment (no bound values): TRUE when contact alias `c` has been touched.
export const touchSql = (alias = 'c') => `(
  EXISTS (SELECT 1 FROM crm_messages m JOIN crm_conversations cv ON cv.id = m.conversation_id AND cv.workspace_id = m.workspace_id
    WHERE m.workspace_id = ${alias}.workspace_id AND m.project_id = ${alias}.project_id AND cv.contact_id = ${alias}.id AND m.status <> 'discarded'
      AND (m.direction = 'inbound' OR m.status NOT IN ('draft', 'blocked', 'failed')))
  OR EXISTS (SELECT 1 FROM crm_call_logs cl WHERE cl.workspace_id = ${alias}.workspace_id AND cl.project_id = ${alias}.project_id AND cl.contact_id = ${alias}.id)
  OR EXISTS (SELECT 1 FROM crm_appointments a WHERE a.workspace_id = ${alias}.workspace_id AND a.project_id = ${alias}.project_id AND a.contact_id = ${alias}.id)
  OR EXISTS (SELECT 1 FROM crm_activity ac WHERE ac.workspace_id = ${alias}.workspace_id AND ac.entity_id = ${alias}.id AND ac.action IN (${DISPOSITIONS.map((a) => `'${a}'`).join(',')}))
)`;

const WHERE = `c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL AND NOT ${touchSql('c')}`;

export async function neverContactedCount(scope) {
  const r = await one(`SELECT COUNT(*) AS n FROM crm_contacts c WHERE ${WHERE}`, [scope.workspaceId, scope.projectId]);
  return Number(r?.n || 0);
}

// Oldest first: the worklist works the longest-waiting contact first.
export async function listNeverContacted(scope, { limit = 100, offset = 0 } = {}) {
  const lim = Math.min(1000, Math.max(1, Number(limit) || 100));
  const off = Math.max(0, Number(offset) || 0);
  const total = await neverContactedCount(scope);
  const contacts = await q(`SELECT c.* FROM crm_contacts c WHERE ${WHERE} ORDER BY c.created_at ASC, c.id ASC LIMIT ? OFFSET ?`,
    [scope.workspaceId, scope.projectId, lim, off]);
  return { total, contacts };
}

export async function isNeverContacted(scope, contactId) {
  const r = await one(`SELECT c.id FROM crm_contacts c WHERE c.id=? AND ${WHERE}`, [Number(contactId), scope.workspaceId, scope.projectId]);
  return !!r;
}

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'there';
export const defaultTextDraft = (contact) => `Hi ${firstName(contact.name)}, just reaching out to introduce ourselves and see if we can help with anything.`;

// One worklist action on one listed contact. Every kind records its
// disposition activity row, so the contact leaves the list exactly once.
export async function recordWorklistAction(scope, contactId, kind, input = {}) {
  const id = Number(contactId);
  const contact = await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL',
    [id, scope.workspaceId, scope.projectId]);
  if (!contact) fail(404, 'Contact not found');
  if (!WORKLIST_ACTIVITY[kind]) fail(400, 'Unknown worklist action');
  if (!(await isNeverContacted(scope, id))) fail(409, 'That contact has already been contacted.');
  const out = { contact_id: id, kind };
  if (kind === 'call') {
    const r = await calls.logCall(scope, { contact_id: id, direction: 'outbound', note: String(input.note || 'Worklist call').slice(0, 1000) });
    out.call_id = r?.id ?? null;
  } else if (kind === 'text') {
    // A draft on the contact's text thread. saveDraft stores it as a draft;
    // nothing is sent from the worklist, ever.
    const conv = await openConversation(scope, { contact_id: id, channel: 'sms' });
    const draft = await saveDraft(scope, { conversation_id: conv.id, body: String(input.body || '').trim() || defaultTextDraft(contact) });
    out.draft_id = draft.id;
    out.conversation_id = conv.id;
  } else if (kind === 'contacted') {
    const days = Number(input.follow_up_days);
    if (input.follow_up_days !== undefined && input.follow_up_days !== '' && !(Number.isFinite(days) && days >= 1 && days <= 365)) {
      fail(400, 'A follow-up is 1 to 365 days out');
    }
    if (Number.isFinite(days) && days >= 1 && days <= 365) {
      const due = new Date(Date.now() + days * 86400000).toISOString().slice(0, 23).replace('T', ' ');
      const r = await q('INSERT INTO crm_manual_actions (workspace_id, project_id, contact_id, workflow_id, run_id, step_id, kind, assignee_id, script, due_at) VALUES (?,?,?,NULL,NULL,\'\',\'followup\',?,?,?)',
        [scope.workspaceId, scope.projectId, id, scope.userId ?? null, `Follow up with ${contact.name}`.slice(0, 2000), due]);
      out.follow_up_id = Number(r.insertId);
    }
  }
  await tx(async (db) => { await activity(db, scope, WORKLIST_ACTIVITY[kind], id, {
    call: 'Worklist: call logged', text: 'Worklist: text draft saved', skip: 'Worklist: skipped', contacted: 'Worklist: marked contacted',
  }[kind]); });
  return out;
}
