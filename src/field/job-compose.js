// src/field/job-compose.js — Roofr L5 RX-w1-43: Compose from the job (Email from scratch, Email from template, Text from scratch,
// Text from template) next to the existing Internal note.
// No send path of its own. A compose form on the job's Inbox tab posts to the CRM inbox's existing `open` action with the job id;
// the CRM inbox opens (or finds) the contact's thread and its composer takes over: drafts, templates (snippets), consent and
// opt-out checks, quiet hours and the send gate are all the existing code. A conversation shows on the job's Inbox through its
// contact (src/field/job-inbox.js), so a contact that is on the job is what links the message to the job.
// Rules: the contact must be the job's customer or one of its extra contacts, in this workspace and project, and one this login
// may reach (crm.assigned_only); a job this login may not see gives "not found". Text options exist only when texting is set up.
// Ids only in URLs: never a message body.
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { jobContactIds, cleanJobId } from '../crm/inbox-job-filter.js';
import { contactOwnSql } from './job-access.js';
import { smsOn, SMS_OFF_DETAIL } from './proposals.js';

export { smsOn, SMS_OFF_DETAIL };

// kind -> the CRM channel and whether the template picker is the focus.
export const COMPOSE_KINDS = {
  email: { channel: 'email', template: false, label: 'Email from scratch' },
  email_template: { channel: 'email', template: true, label: 'Email from template' },
  text: { channel: 'sms', template: false, label: 'Text from scratch' },
  text_template: { channel: 'sms', template: true, label: 'Text from template' },
};
export function cleanComposeKind(v) { const k = String(v ?? '').trim().toLowerCase(); return Object.hasOwn(COMPOSE_KINDS, k) ? k : ''; }

// Where a compose choice opens: the job's Inbox tab with that compose form showing. Ids and words only.
export function composeHref(projectId, jobId, kind) {
  return `/field/job?${new URLSearchParams({ project: String(projectId), job: String(jobId), tab: 'inbox', compose: kind })}#job-compose`;
}

// The Compose menu of the job page. canSend: the login may write in the CRM inbox (same scope the CRM composer needs).
// canNote: the login may add a note to the job (jobs.edit). texting: texting is set up (smsOn()). Pure.
export function composeMenu({ projectId, jobId, canSend, canNote, texting }) {
  const items = [];
  if (canSend) {
    for (const [kind, k] of Object.entries(COMPOSE_KINDS)) {
      if (k.channel === 'sms' && !texting) continue;
      items.push({ key: kind, label: k.label, href: composeHref(projectId, jobId, kind) });
    }
  }
  if (canNote) items.push({ key: 'note', label: 'Internal note', href: `/field/job?${new URLSearchParams({ project: String(projectId), job: String(jobId), tab: 'thread' })}#note` });
  return items;
}
// The two entries the drawer's New menu adds (src/field/job-drawer.js). Pure.
export function newMenuItems({ projectId, jobId, canSend, texting }) {
  if (!canSend) return [];
  const out = [{ key: 'email', label: 'New email', href: composeHref(projectId, jobId, 'email') }];
  if (texting) out.push({ key: 'text', label: 'New text', href: composeHref(projectId, jobId, 'text') });
  return out;
}

// The job's contacts the login may message, with what each can receive. [] for a job this login may not see.
export async function contactChoices(scope, jobId) {
  const ids = await jobContactIds(scope, jobId);
  if (!ids || !ids.length) return [];
  const mine = await contactOwnSql(scope, 'c');
  const rows = await q(`SELECT c.id, c.name, c.email, c.phone FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.id IN (${ids.map(() => '?').join(',')})${mine.sql} ORDER BY c.name, c.id`,
    [scope.workspaceId, scope.projectId, ...ids, ...mine.args]);
  return rows.map((r) => ({ id: Number(r.id), name: r.name || `Contact ${r.id}`, has_email: !!String(r.email || '').trim(), has_phone: !!String(r.phone || '').trim() }));
}

// Server-side gate for `open` when it names a job (the compose forms): a valid job id, a channel the compose menu offers, texting set
// up for a text, and a contact that is on this job in this project and one the login may reach. 404 for anything else, so a
// contact or job of another project or workspace answers like one that does not exist. Throws crm errors (statusCode, message).
export async function requireComposeTarget(scope, input) {
  const jobId = cleanJobId(input.job);
  if (!jobId) fail(400, 'Job not found');
  const channel = String(input.channel ?? '').trim().toLowerCase();
  if (channel !== 'email' && channel !== 'sms') fail(400, 'Compose an email or a text from a job');
  if (channel === 'sms' && !smsOn()) fail(409, SMS_OFF_DETAIL);
  const ids = await jobContactIds(scope, jobId);
  if (!ids) fail(404, 'Job not found');
  const contactId = Number(String(input.contact_id ?? '').trim());
  if (!Number.isInteger(contactId) || contactId <= 0 || !ids.includes(contactId)) fail(404, 'Contact not found on this job');
  const own = await contactChoices(scope, jobId);
  if (!own.some((c) => c.id === contactId)) fail(404, 'Contact not found on this job'); // outside this login's set (crm.assigned_only)
  return { jobId: Number(jobId), contactId, channel };
}
