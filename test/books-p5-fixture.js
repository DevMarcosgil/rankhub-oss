// test/books-p5-fixture.js — shared by test/books-p5-*.test.js (not a test file: the runner's glob is test/*.test.js).
// Builds on the PR 4 fixture: one book on the contractor chart, live from 2026-01-01. Adds the live entry rows of one
// source ([account number, debit, credit, basis]), a job, and an assigned-only login that sees one job.
import { q } from '../src/db.js';
import * as fstore from '../src/field/store.js';
import { hashPassword } from '../src/auth.js';
import { createBrowser } from './helpers.js';
import { session } from './books-p4-fixture.js';

export { makeBook, memberWith, net, balanced, count, journalCount, session } from './books-p4-fixture.js';

export const rows = async (projectId, kind, sourceId) => (await q(`SELECT a.number, l.debit_cents, l.credit_cents, l.basis FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id JOIN books_accounts a ON a.id=l.account_id
  WHERE j.project_id=? AND j.source_kind=? AND j.source_id=? AND j.reversal_of_id=0 AND j.locked=0 ORDER BY j.id, l.id`, [projectId, kind, sourceId])).map((r) => [r.number, Number(r.debit_cents), Number(r.credit_cents), r.basis]);
export const entryDate = async (projectId, kind, sourceId) => {
  const r = await q('SELECT entry_date FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=? AND reversal_of_id=0 AND locked=0 ORDER BY id DESC LIMIT 1', [projectId, kind, sourceId]);
  return r[0] ? new Date(r[0].entry_date).toISOString().slice(0, 10) : null;
};
export const newJob = (t, name = 'Ann Lee') => fstore.createJobTx(t.s, { customer_name: name });
// A member whose role sees money and Books but only the jobs assigned to them (job-access.js ASSIGNED_ONLY).
export async function assignedOnly(app, t, jobId, email, perms = ['books.view', 'books.edit', 'jobs.view', 'money.view', 'money.edit']) {
  const uid = Number((await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId);
  const role = Number((await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, `Assigned ${email}`, JSON.stringify([...perms, 'jobs.assigned_only'])])).insertId);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  await q('INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id, role_label, assigned_by) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, jobId, uid, 'crew', t.userId]);
  return { userId: uid, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: uid }, b: app ? createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` }) : null };
}
// A member holding exactly these Team permissions, as a scope (no browser): module-level tests.
export async function memberScope(t, perms, email) {
  const uid = Number((await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId);
  const role = Number((await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, `Role ${email}`, JSON.stringify(perms)])).insertId);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  return { userId: uid, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: uid } };
}
