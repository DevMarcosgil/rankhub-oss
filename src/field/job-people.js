// src/field/job-people.js — R5a (Roofr #95, migration 260): any number of people per role on a job.
// Roles: sales_rep, crew, subcontractor. A row names a login (user_id), a crew member or subcontractor (member_id, a
// field_crew_members row) or only a typed name. Rules:
//  - visibility: a row with a user_id makes the job visible to that login under the assigned-jobs-only rule (job-access.js
//    visibleJobIds reads this table next to field_job_assignments), so EVERY listed login sees the job, not just the first.
//  - mirror: field_jobs.sales_rep / crew keep the joined names (boards, filters, reports, the Roofing Books sheet and the
//    calendar read them) and subcontractor_member_id keeps the first subcontractor. Writing the list rewrites the mirror in
//    the same transaction and bumps the job revision, so no reader has to change.
//  - a text edit of sales_rep / crew on the job (Overview form, sheet, import, chat) goes through reconcileText: when the
//    typed text is no longer the mirror of the list, the list for that role becomes the typed names (split on commas).
//  - nothing here carries money, and writes need jobs.edit (the tool guard) plus access to the job (BUG-002).
import { q } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { lockJob, writeLog } from './store.js';
import { queueSync } from './sync-outbox.js';

export const ROLES = ['sales_rep', 'crew', 'subcontractor'];
export const ROLE_LABELS = { sales_rep: 'Sales rep', crew: 'Crew', subcontractor: 'Subcontractor' };
export const MAX_PER_ROLE = 25;
const MIRROR_MAX = { sales_rep: 80, crew: 120 }; // the field_jobs column widths (store.js TEXT)

const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const roleOf = (v) => { const r = String(v ?? '').trim().toLowerCase(); if (!ROLES.includes(r)) fail(400, `Role must be one of: ${ROLES.join(', ')}`); return r; };
const key = (name) => clean(name).toLowerCase();
const rows = (db, sql, args) => (db ? db.all(sql, args) : q(sql, args));

// The joined names a role shows in the old text columns.
export function mirrorText(role, names) {
  const max = MIRROR_MAX[role];
  const text = names.map(clean).filter(Boolean).join(', ');
  return max ? text.slice(0, max) : text;
}
// Typed text -> names: split on commas and semicolons, trimmed, no blanks, no repeats (case-insensitive).
export function namesFromText(text) {
  const seen = new Set(); const out = [];
  for (const part of String(text ?? '').split(/[,;]/)) {
    const n = clean(part).slice(0, 120);
    if (n && !seen.has(key(n))) { seen.add(key(n)); out.push(n); }
  }
  return out;
}

export async function listPeople(scope, jobId, db = null) {
  const list = await rows(db, 'SELECT id, role, user_id, member_id, name, position FROM field_job_people WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY FIELD(role, \'sales_rep\', \'crew\', \'subcontractor\'), position, id', [jobId, scope.workspaceId, scope.projectId]);
  return list.map((r) => ({ id: Number(r.id), role: r.role, role_label: ROLE_LABELS[r.role] || r.role, user_id: r.user_id == null ? null : Number(r.user_id), member_id: r.member_id == null ? null : Number(r.member_id), name: r.name }));
}
// job_id -> people, for the board and the calendar (one query).
export async function peopleByJob(scope, jobIds) {
  const ids = [...new Set((jobIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  const out = {};
  if (!ids.length) return out;
  const list = await q(`SELECT job_id, role, name, user_id FROM field_job_people WHERE workspace_id=? AND project_id=? AND job_id IN (${ids.map(() => '?').join(',')}) ORDER BY position, id`, [scope.workspaceId, scope.projectId, ...ids]);
  for (const r of list) (out[Number(r.job_id)] ||= []).push({ role: r.role, name: r.name, user_id: r.user_id == null ? null : Number(r.user_id) });
  return out;
}
// The logins on a job (for notifications): people rows with a login.
export async function userIdsOnJob(db, scope, jobId) {
  return (await rows(db, 'SELECT DISTINCT user_id FROM field_job_people WHERE job_id=? AND workspace_id=? AND user_id IS NOT NULL', [jobId, scope.workspaceId])).map((r) => Number(r.user_id));
}

// Resolve one entry of the input to { user_id, member_id, name }.
async function resolveEntry(db, scope, role, e) {
  if (typeof e === 'string') e = { name: e };
  if (!e || typeof e !== 'object') fail(400, 'Each person needs a login, a crew member or a name.');
  if (e.user_id != null && String(e.user_id).trim() !== '') {
    const uid = idOf(e.user_id, 'Login');
    const u = await db.get(`SELECT u.id, u.name, u.email FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=?
      WHERE u.id=? AND u.deactivated_at IS NULL AND (u.workspace_id=? OR m.user_id IS NOT NULL)`, [scope.workspaceId, uid, scope.workspaceId]);
    if (!u) fail(404, 'That login is not an active member of this workspace.');
    return { user_id: Number(u.id), member_id: null, name: clean(u.name || u.email).slice(0, 120) };
  }
  if (e.member_id != null && String(e.member_id).trim() !== '') {
    const m = await db.get('SELECT id, user_id, name, company, kind FROM field_crew_members WHERE id=? AND workspace_id=? AND project_id=?', [idOf(e.member_id, 'Crew member'), scope.workspaceId, scope.projectId]);
    if (!m) fail(404, 'Crew member not found.');
    if (role === 'subcontractor' && m.kind !== 'sub') fail(400, 'A subcontractor must be a crew member of kind subcontractor (add one on Work Orders).');
    return { user_id: m.user_id == null ? null : Number(m.user_id), member_id: Number(m.id), name: clean(`${m.name}${m.company ? ` (${m.company})` : ''}`).slice(0, 120) };
  }
  const name = clean(e.name).slice(0, 120);
  if (!name) fail(400, 'Each person needs a login, a crew member or a name.');
  if (role === 'subcontractor') fail(400, 'Pick a subcontractor from the list (add one on Work Orders).');
  return { user_id: null, member_id: null, name };
}

// Rewrites field_jobs' text columns from the list, inside the caller's transaction.
export async function writeMirror(db, scope, job, { said, source = 'app' } = {}) {
  const all = await db.all('SELECT role, member_id, name FROM field_job_people WHERE job_id=? AND workspace_id=? ORDER BY position, id', [job.id, scope.workspaceId]);
  const names = (role) => all.filter((r) => r.role === role).map((r) => r.name);
  const sales = mirrorText('sales_rep', names('sales_rep')); const crew = mirrorText('crew', names('crew'));
  const firstSub = all.find((r) => r.role === 'subcontractor' && r.member_id != null);
  await db.run('UPDATE field_jobs SET sales_rep=?, crew=?, subcontractor_member_id=?, revision=revision+1, updated_by=? WHERE id=? AND workspace_id=?', [sales, crew, firstSub ? Number(firstSub.member_id) : null, source, job.id, scope.workspaceId]);
  if (said) await writeLog(db, scope, job.id, 'update_job', said, { source });
  await queueSync(db, scope, 'job', job.id, { source });
}

// Replace the whole list of one role. people = array of { user_id } | { member_id } | { name } | 'Name'.
export async function setPeople(scope, input = {}) {
  const role = roleOf(input.role);
  let list = input.people;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { fail(400, 'people must be a JSON list'); } }
  if (!Array.isArray(list)) fail(400, 'people must be a list');
  if (list.length > MAX_PER_ROLE) fail(400, `At most ${MAX_PER_ROLE} people per role`);
  return tx(async (db) => {
    const job = await lockJob(db, scope, input.job_id);
    const before = (await db.all('SELECT name FROM field_job_people WHERE job_id=? AND role=? AND workspace_id=? ORDER BY position, id', [job.id, role, scope.workspaceId])).map((r) => r.name);
    const resolved = []; const seen = new Set();
    for (const e of list) {
      const r = await resolveEntry(db, scope, role, e);
      if (seen.has(key(r.name))) continue;
      seen.add(key(r.name)); resolved.push(r);
    }
    await db.run('DELETE FROM field_job_people WHERE job_id=? AND role=? AND workspace_id=?', [job.id, role, scope.workspaceId]);
    let pos = 0;
    for (const r of resolved) await db.run('INSERT INTO field_job_people (workspace_id, project_id, job_id, role, user_id, member_id, name, position, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, role, r.user_id, r.member_id, r.name, ++pos, scope.userId || null]);
    const after = resolved.map((r) => r.name);
    if (before.join('|') === after.join('|')) return { job_id: Number(job.id), role, count: after.length, changed: false };
    await writeMirror(db, scope, job, { said: `${ROLE_LABELS[role]}: ${before.join(', ') || '(none)'} → ${after.join(', ') || '(none)'}` });
    return { job_id: Number(job.id), role, count: after.length, changed: true };
  });
}
export async function addPerson(scope, input = {}) {
  const role = roleOf(input.role);
  return tx(async (db) => {
    const job = await lockJob(db, scope, input.job_id);
    const have = await db.all('SELECT name FROM field_job_people WHERE job_id=? AND role=? AND workspace_id=? ORDER BY position, id', [job.id, role, scope.workspaceId]);
    if (have.length >= MAX_PER_ROLE) fail(400, `At most ${MAX_PER_ROLE} people per role`);
    const r = await resolveEntry(db, scope, role, { user_id: input.user_id, member_id: input.member_id, name: input.name });
    if (have.some((h) => key(h.name) === key(r.name))) return { job_id: Number(job.id), role, changed: false };
    await db.run('INSERT INTO field_job_people (workspace_id, project_id, job_id, role, user_id, member_id, name, position, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, role, r.user_id, r.member_id, r.name, have.length + 1, scope.userId || null]);
    await writeMirror(db, scope, job, { said: `${ROLE_LABELS[role]} added: ${r.name}` });
    return { job_id: Number(job.id), role, changed: true };
  });
}
export async function removePerson(scope, input = {}) {
  return tx(async (db) => {
    const job = await lockJob(db, scope, input.job_id);
    const p = await db.get('SELECT id, role, name FROM field_job_people WHERE id=? AND job_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.person_id, 'Person'), job.id, scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Person not found on this job');
    await db.run('DELETE FROM field_job_people WHERE id=? AND workspace_id=?', [p.id, scope.workspaceId]);
    await writeMirror(db, scope, job, { said: `${ROLE_LABELS[p.role] || p.role} removed: ${p.name}` });
    return { job_id: Number(job.id), role: p.role, changed: true };
  });
}

// store.js createJob / updateJob call this after the job row was written (inside their transaction): when the typed
// sales_rep / crew is not the mirror of the list, the list becomes the typed names. No log line (the caller logs the text
// change), no revision bump (the caller already bumped it). Logins and crew members of a name that stays are kept.
export async function reconcileText(db, scope, job) {
  for (const role of ['sales_rep', 'crew']) {
    const list = await db.all('SELECT id, user_id, member_id, name FROM field_job_people WHERE job_id=? AND role=? AND workspace_id=? ORDER BY position, id', [job.id, role, scope.workspaceId]);
    const typed = clean(job[role]);
    if (typed === mirrorText(role, list.map((r) => r.name))) continue;
    const names = namesFromText(typed);
    const keep = new Map(list.map((r) => [key(r.name), r]));
    await db.run('DELETE FROM field_job_people WHERE job_id=? AND role=? AND workspace_id=?', [job.id, role, scope.workspaceId]);
    let pos = 0;
    for (const n of names) {
      const old = keep.get(key(n));
      await db.run('INSERT INTO field_job_people (workspace_id, project_id, job_id, role, user_id, member_id, name, position, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [job.workspace_id, job.project_id, job.id, role, old?.user_id ?? null, old?.member_id ?? null, n, ++pos, scope.userId || null]);
    }
  }
}
// jobs-org setJobMeta changed the single subcontractor: the new one leads the list, the old lead leaves, the rest stay.
export async function setPrimarySubcontractor(db, scope, job, memberId, label) {
  const oldId = job.subcontractor_member_id == null ? null : Number(job.subcontractor_member_id);
  if (oldId != null) await db.run("DELETE FROM field_job_people WHERE job_id=? AND workspace_id=? AND role='subcontractor' AND member_id=?", [job.id, scope.workspaceId, oldId]);
  if (memberId != null) {
    const m = await db.get('SELECT user_id FROM field_crew_members WHERE id=? AND workspace_id=?', [memberId, scope.workspaceId]);
    await db.run("DELETE FROM field_job_people WHERE job_id=? AND workspace_id=? AND role='subcontractor' AND member_id=?", [job.id, scope.workspaceId, memberId]);
    await db.run("UPDATE field_job_people SET position=position+1 WHERE job_id=? AND workspace_id=? AND role='subcontractor'", [job.id, scope.workspaceId]);
    await db.run("INSERT INTO field_job_people (workspace_id, project_id, job_id, role, user_id, member_id, name, position, created_by) VALUES (?,?,?,?,?,?,?,1,?)", [scope.workspaceId, scope.projectId, job.id, 'subcontractor', m?.user_id ?? null, memberId, String(label).slice(0, 120), scope.userId || null]);
  }
}

// The choices for the job page's People form: active logins and the crew members of this project.
export async function choices(scope) {
  const [logins, members] = await Promise.all([
    q(`SELECT u.id, u.name, u.email FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=? WHERE u.deactivated_at IS NULL AND (u.workspace_id=? OR m.user_id IS NOT NULL) ORDER BY u.name, u.id LIMIT 300`, [scope.workspaceId, scope.workspaceId]),
    q('SELECT m.id, m.name, m.company, m.kind FROM field_crew_members m WHERE m.workspace_id=? AND m.project_id=? ORDER BY m.name, m.id LIMIT 300', [scope.workspaceId, scope.projectId]),
  ]);
  return {
    logins: logins.map((u) => ({ id: Number(u.id), label: u.name || u.email })),
    members: members.map((m) => ({ id: Number(m.id), kind: m.kind, label: `${m.name}${m.company ? ` (${m.company})` : ''}` })),
  };
}

// jobs-org mergeJobs: the merged job's people join the survivor's (a name already there stays as it is), then the mirror
// is rewritten so the survivor's text columns name all of them.
export async function mergePeople(db, scope, survivor, merged) {
  const top = await db.get('SELECT MAX(position) AS p FROM field_job_people WHERE job_id=? AND workspace_id=?', [survivor.id, scope.workspaceId]).catch(() => null);
  const offset = Number(top?.p || 0) + 100; // keeps the survivor's own people first; writeMirror reads by position
  const moved = await db.run('INSERT IGNORE INTO field_job_people (workspace_id, project_id, job_id, role, user_id, member_id, name, position, created_by) SELECT workspace_id, project_id, ?, role, user_id, member_id, name, position+?, created_by FROM field_job_people WHERE job_id=? AND workspace_id=?', [survivor.id, offset, merged.id, scope.workspaceId]);
  if (Number(moved.affectedRows || 0) > 0) await writeMirror(db, scope, survivor, {});
  return Number(moved.affectedRows || 0);
}
