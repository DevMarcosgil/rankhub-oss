// src/field/job-contacts.js - extra contacts on a job (Roofr RX-w1-41, migration 501) and who an automation email
// reaches by role (RX-w5-17). The primary customer is field_jobs.contact_id; the others live in field_job_contacts with a
// free label. A contact's type (Customer, Insurance, Supplier, Vendor, Crew lead) is its crm_contact_profile type.
import { q, one } from '../db.js';
import { fail, str, idOf } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import { writeLog } from './store.js';

export const EMAIL_ROLES = Object.freeze({
  primary: 'Primary customer', all_customers: 'All customers on the job', insurance: 'Insurance contacts', supplier: 'Suppliers',
  vendor: 'Vendors', crew_lead: 'Crew leads', all: 'Every contact on the job',
});
const ROLE_TYPE = { insurance: 'insurance', supplier: 'supplier', vendor: 'vendor', crew_lead: 'crew lead' };

// Pure: the contacts of a job that one role reaches. people: [{ contact_id, type, primary }]. Unknown role = [].
export function recipientsFor(role, people) {
  const list = people || [];
  const typeOf = p => String(p.type || 'Customer').toLowerCase();
  let out;
  if (role === 'primary') out = list.filter(p => p.primary);
  else if (role === 'all_customers') out = list.filter(p => p.primary || typeOf(p) === 'customer');
  else if (role === 'all') out = list;
  else if (ROLE_TYPE[role]) out = list.filter(p => typeOf(p) === ROLE_TYPE[role]);
  else out = [];
  return [...new Set(out.map(p => Number(p.contact_id)))];
}

// The primary customer and the extra contacts of a job. db: anything with all(); defaults to the pool.
export async function jobPeople(workspaceId, jobId, db = { all: q }, projectId = null) {
  const rows = await db.all(`SELECT c.id AS contact_id, c.name, c.email, c.phone, COALESCE(p.contact_type, 'Customer') AS type, jc.label, (j.contact_id = c.id) AS is_primary
    FROM field_jobs j JOIN crm_contacts c ON c.workspace_id=j.workspace_id AND c.project_id=j.project_id AND c.deleted_at IS NULL AND (c.id=j.contact_id OR c.id IN (SELECT x.contact_id FROM field_job_contacts x WHERE x.job_id=j.id AND x.workspace_id=j.workspace_id))
    LEFT JOIN field_job_contacts jc ON jc.job_id=j.id AND jc.contact_id=c.id AND jc.workspace_id=j.workspace_id
    LEFT JOIN crm_contact_profile p ON p.contact_id=c.id AND p.workspace_id=c.workspace_id
    WHERE j.id=? AND j.workspace_id=?${projectId == null ? '' : ' AND j.project_id=?'} ORDER BY is_primary DESC, c.name`, [Number(jobId), workspaceId, ...(projectId == null ? [] : [Number(projectId)])]);
  return rows.map(r => ({ contact_id: Number(r.contact_id), name: r.name || '', email: r.email || '', phone: r.phone || '', type: r.type, label: r.label || '', primary: !!Number(r.is_primary) }));
}
async function ownJob(scope, jobId) {
  const job = await one('SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  return job;
}
export async function listJobContacts(scope, jobId) {
  const job = await ownJob(scope, jobId);
  return jobPeople(scope.workspaceId, job.id, { all: q }, scope.projectId);
}
// Adds a contact of this project by id or by its email. The primary customer is not added twice.
export async function addJobContact(scope, input = {}) {
  const job = await ownJob(scope, input.job_id);
  const email = str(input.email ?? '', { max: 254, label: 'Email' }).toLowerCase();
  const c = input.contact_id ? await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId])
    : email ? await one('SELECT id, name FROM crm_contacts WHERE LOWER(email)=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [email, scope.workspaceId, scope.projectId])
      : fail(400, 'Type the contact\'s email');
  if (!c) fail(404, 'No contact with that email. Add the contact on the Contacts page first.');
  if (Number(job.contact_id) === Number(c.id)) fail(409, 'That contact is already the primary customer');
  const label = str(input.label ?? '', { max: 60, label: 'Label' }) || null;
  const n = await one('SELECT COUNT(*) AS n FROM field_job_contacts WHERE job_id=? AND workspace_id=?', [job.id, scope.workspaceId]);
  if (Number(n.n) >= 30) fail(400, 'At most 30 extra contacts on a job');
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id, label, created_by) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE label=VALUES(label)', [scope.workspaceId, scope.projectId, job.id, c.id, label, scope.userId ?? null]);
  await writeLog({ run: q }, scope, job.id, 'update_job', `Contact added: ${c.name}${label ? ` (${label})` : ''}`, {}).catch(() => {});
  return { job_id: Number(job.id), contact_id: Number(c.id), label };
}
export async function removeJobContact(scope, input = {}) {
  const job = await ownJob(scope, input.job_id);
  const r = await q('DELETE FROM field_job_contacts WHERE job_id=? AND contact_id=? AND workspace_id=? AND project_id=?', [job.id, idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'That contact is not on this job');
  return { job_id: Number(job.id), removed: true };
}
