// Email sequences, W2.2 (D-A2-047, GHL "Sequences"). A short run of plain-text emails to one contact, each after a wait, that STOPS the
// moment the contact replies (any inbound message on any of their threads after they were enrolled). One active sequence per contact:
// enrolling somebody already in one is refused, so a person never gets two sequences at once.
// Sending rules are the same ones every email obeys, because each step is an ordinary draft sent through email-out.js `deliver`: the
// outbound switch, consent for that exact address, unsubscribes, bounces, quiet hours, the daily limit and the provider chain. A step
// the gate blocks ends that contact's run with the reason written on it; nothing is retried behind your back. Every email carries the
// unsubscribe line. Writes are owner/admin (the tool checks); a login limited to "my contacts and deals only" enrols and sees only
// its own contacts.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { contactOwnSql } from '../field/job-access.js';
import { cleanSteps, parseSteps, nextStepAt } from './email-rules-w22.js';
import { saveDraft, openConversation, eligibility, normalizeAddress } from './messaging.js';
import { renderMergeFields } from './depth.js';
import { deliver } from './email-out.js';

export const SEQUENCE_JOB = 'crm_sequence_tick';
const TICK_MINUTES = 5;
const MAX_ENROLL = 200;
const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);
const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const idList = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];

export async function listSequences(scope, { folder = '' } = {}) {
  const w = folder === 'none' ? ' AND s.folder_id IS NULL' : /^\d{1,12}$/.test(String(folder)) ? ' AND s.folder_id=?' : '';
  const rows = await q(`SELECT s.id, s.name, s.status, s.stop_on_reply, s.steps, s.folder_id, s.revision, s.created_at, s.updated_at,
      (SELECT COUNT(*) FROM crm_sequence_enrollments e WHERE e.sequence_id=s.id AND e.workspace_id=s.workspace_id AND e.state='active') AS active,
      (SELECT COUNT(*) FROM crm_sequence_enrollments e WHERE e.sequence_id=s.id AND e.workspace_id=s.workspace_id AND e.state='replied') AS replied,
      (SELECT COUNT(*) FROM crm_sequence_enrollments e WHERE e.sequence_id=s.id AND e.workspace_id=s.workspace_id AND e.state='done') AS finished
    FROM crm_sequences s WHERE s.workspace_id=? AND s.project_id=?${w} ORDER BY s.name, s.id LIMIT 200`, [scope.workspaceId, scope.projectId, ...(w.includes('?') ? [Number(folder)] : [])]);
  return rows.map((r) => ({ ...r, id: Number(r.id), stop_on_reply: !!Number(r.stop_on_reply), steps: parseSteps(r.steps), active: Number(r.active), replied: Number(r.replied), finished: Number(r.finished) }));
}
export async function readSequence(scope, id) {
  const s = await one('SELECT * FROM crm_sequences WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Sequence'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Sequence not found');
  return { ...s, id: Number(s.id), stop_on_reply: !!Number(s.stop_on_reply), steps: parseSteps(s.steps) };
}
async function checkFolder(db, scope, folderId) {
  if (folderId === undefined || folderId === null || folderId === '') return null;
  const f = await db.get("SELECT id FROM crm_email_folders WHERE id=? AND workspace_id=? AND project_id=? AND kind='sequence'", [idOf(folderId, 'Folder'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'Folder not found');
  return Number(f.id);
}
export async function saveSequence(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Sequence name' });
  const steps = cleanSteps(input.steps);
  if (steps.error) fail(400, steps.error);
  return tx(async (db) => {
    const folderId = await checkFolder(db, scope, input.folder_id);
    if (input.sequence_id) {
      const s = await db.get('SELECT * FROM crm_sequences WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.sequence_id, 'Sequence'), scope.workspaceId, scope.projectId]);
      if (!s) fail(404, 'Sequence not found');
      if (input.revision !== undefined && Number(input.revision) !== Number(s.revision)) fail(409, 'This sequence changed. Refresh before saving.');
      await db.run('UPDATE crm_sequences SET name=?, steps=?, stop_on_reply=?, folder_id=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?',
        [name, JSON.stringify(steps.value), input.stop_on_reply === undefined ? s.stop_on_reply : flag(input.stop_on_reply), input.folder_id === undefined ? s.folder_id : folderId, s.id, scope.workspaceId]);
      await activity(db, scope, 'sequence.updated', s.id, name);
      return { id: Number(s.id) };
    }
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_sequences WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 100) fail(400, 'Use up to 100 sequences per project');
    const r = await db.run("INSERT INTO crm_sequences (workspace_id, project_id, folder_id, name, status, stop_on_reply, steps, created_by) VALUES (?,?,?,?,'paused',?,?,?)",
      [scope.workspaceId, scope.projectId, folderId, name, input.stop_on_reply === undefined ? 1 : flag(input.stop_on_reply), JSON.stringify(steps.value), scope.userId ?? null]);
    await activity(db, scope, 'sequence.created', r.insertId, name);
    return { id: Number(r.insertId) };
  });
}
export async function setSequenceStatus(scope, input) {
  const status = input.status === 'active' ? 'active' : input.status === 'paused' ? 'paused' : fail(400, 'Status is active or paused');
  const s = await readSequence(scope, input.sequence_id);
  await q('UPDATE crm_sequences SET status=? WHERE id=? AND workspace_id=?', [status, s.id, scope.workspaceId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'sequence.status',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, s.id, `${s.name}: ${status}`]);
  if (status === 'active') await ensureSequenceJob();
  return { id: s.id, status };
}
export async function deleteSequence(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the delete');
  return tx(async (db) => {
    const s = await db.get('SELECT id, name FROM crm_sequences WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.sequence_id, 'Sequence'), scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Sequence not found');
    await db.run("UPDATE crm_sequence_enrollments SET state='stopped', stop_reason='Sequence deleted', active_key=NULL, next_at=NULL, ended_at=CURRENT_TIMESTAMP WHERE sequence_id=? AND workspace_id=? AND state='active'", [s.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_sequences WHERE id=? AND workspace_id=?', [s.id, scope.workspaceId]);
    await activity(db, scope, 'sequence.deleted', s.id, s.name);
    return { deleted: true, id: Number(s.id) };
  });
}

// contact_id or contact_ids. Returns { enrolled, skipped: [{ contact_id, reason }] }.
export async function enroll(scope, input) {
  const s = await readSequence(scope, input.sequence_id);
  const ids = idList(input.contact_ids ?? input.contact_id);
  if (!ids.length) fail(400, 'Choose at least one contact');
  if (ids.length > MAX_ENROLL) fail(400, `Enrol up to ${MAX_ENROLL} contacts at a time`);
  const own = await contactOwnSql(scope, 'c');
  const skipped = []; let enrolled = 0;
  for (const cid of ids) {
    const out = await tx(async (db) => {
      const c = await db.get(`SELECT c.id, c.email FROM crm_contacts c WHERE c.id=? AND c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL AND c.archived_at IS NULL${own.sql}`, [cid, scope.workspaceId, scope.projectId, ...own.args]);
      if (!c) return { reason: 'Contact not found' };
      const why = await eligibility(db, scope, c.id, 'email', normalizeAddress('email', c.email));
      if (why) return { reason: why };
      if (await db.get("SELECT id FROM crm_sequence_enrollments WHERE workspace_id=? AND contact_id=? AND state='active'", [scope.workspaceId, c.id])) return { reason: 'Already in a sequence' };
      const now = new Date();
      try {
        await db.run("INSERT INTO crm_sequence_enrollments (workspace_id, project_id, sequence_id, contact_id, state, next_at, enrolled_by, active_key) VALUES (?,?,?,?, 'active', ?, ?, 'active')",
          [scope.workspaceId, scope.projectId, s.id, c.id, toMysql(nextStepAt(s.steps, 0, now) || now), scope.userId ?? null]);
      } catch (e) { if (e.code === 'ER_DUP_ENTRY') return { reason: 'Already in a sequence' }; throw e; }
      await activity(db, scope, 'sequence.enrolled', c.id, s.name);
      return {};
    });
    if (out.reason) skipped.push({ contact_id: cid, reason: out.reason }); else enrolled += 1;
  }
  if (enrolled && s.status === 'active') await ensureSequenceJob();
  return { enrolled, skipped };
}
export async function stopEnrollment(scope, input) {
  const own = await contactOwnSql(scope, 'c');
  const e = await one(`SELECT e.id, e.state FROM crm_sequence_enrollments e JOIN crm_contacts c ON c.id=e.contact_id AND c.workspace_id=e.workspace_id WHERE e.id=? AND e.workspace_id=? AND e.project_id=?${own.sql}`, [idOf(input.enrollment_id, 'Enrolment'), scope.workspaceId, scope.projectId, ...own.args]);
  if (!e) fail(404, 'Enrolment not found');
  await q("UPDATE crm_sequence_enrollments SET state='stopped', stop_reason='Removed by a person', active_key=NULL, next_at=NULL, ended_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND state='active'", [e.id, scope.workspaceId]);
  return { id: Number(e.id), stopped: e.state === 'active' };
}
export async function listEnrollments(scope, { sequence_id: sid = '', state = '' } = {}) {
  const own = await contactOwnSql(scope, 'c');
  const ok = ['active', 'done', 'replied', 'stopped'].includes(state);
  const rows = await q(`SELECT e.id, e.sequence_id, e.contact_id, e.step_index, e.state, e.stop_reason, e.next_at, e.enrolled_at, e.ended_at, c.name, c.email
    FROM crm_sequence_enrollments e JOIN crm_contacts c ON c.id=e.contact_id AND c.workspace_id=e.workspace_id
    WHERE e.workspace_id=? AND e.project_id=?${sid ? ' AND e.sequence_id=?' : ''}${ok ? ' AND e.state=?' : ''}${own.sql} ORDER BY e.id DESC LIMIT 300`,
  [scope.workspaceId, scope.projectId, ...(sid ? [idOf(sid, 'Sequence')] : []), ...(ok ? [state] : []), ...own.args]);
  return rows.map((r) => ({ ...r, id: Number(r.id), sequence_id: Number(r.sequence_id), contact_id: Number(r.contact_id), step_index: Number(r.step_index) }));
}

// ---------- the tick ----------
async function end(e, state, reason) {
  await q('UPDATE crm_sequence_enrollments SET state=?, stop_reason=?, active_key=NULL, next_at=NULL, ended_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?', [state, String(reason || '').slice(0, 120), e.id, e.workspace_id]);
  return { state, reason };
}
// Has the contact written back since they were enrolled? Any inbound message on any of their threads counts.
export async function hasReplied(workspaceId, contactId, since) {
  const r = await one("SELECT m.id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE v.workspace_id=? AND v.contact_id=? AND m.direction='inbound' AND m.created_at>=? LIMIT 1", [workspaceId, contactId, since]);
  return !!r;
}
export async function runOne(e, { now = new Date() } = {}) {
  const s = await one("SELECT * FROM crm_sequences WHERE id=? AND workspace_id=? AND status='active'", [e.sequence_id, e.workspace_id]);
  if (!s) return { skipped: 'paused' };
  const steps = parseSteps(s.steps);
  const step = steps[e.step_index];
  if (!step) return end(e, 'done', '');
  if (Number(s.stop_on_reply) && await hasReplied(e.workspace_id, e.contact_id, e.enrolled_at)) return end(e, 'replied', 'The contact replied');
  const scope = { workspaceId: e.workspace_id, projectId: e.project_id, userId: null, via: 'sequence' };
  const c = await one('SELECT id, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND archived_at IS NULL', [e.contact_id, e.workspace_id, e.project_id]);
  if (!c) return end(e, 'stopped', 'The contact was removed');
  const conv = await openConversation(scope, { contact_id: c.id, channel: 'email' });
  const subject = (await renderMergeFields(scope, step.subject, c.id)).replace(/\s+/g, ' ').trim().slice(0, 200) || step.subject;
  const draft = await saveDraft(scope, { conversation_id: conv.id, subject, body: step.body, source_type: 'sequence', source_name: s.name });
  await q('UPDATE crm_messages SET sequence_id=? WHERE id=? AND workspace_id=?', [s.id, draft.id, e.workspace_id]);
  const out = await deliver(e.workspace_id, Number(draft.id), { projectId: e.project_id, now });
  if (out.status === 'blocked' || out.status === 'failed' || out.status === 'discarded') return end(e, 'stopped', `Step ${e.step_index + 1}: ${out.reason || out.status}`);
  const nextIndex = e.step_index + 1;
  if (nextIndex >= steps.length) {
    await q("UPDATE crm_sequence_enrollments SET step_index=?, state='done', active_key=NULL, next_at=NULL, ended_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?", [nextIndex, e.id, e.workspace_id]);
    return { state: 'done', sent: out.status };
  }
  await q('UPDATE crm_sequence_enrollments SET step_index=?, next_at=? WHERE id=? AND workspace_id=?', [nextIndex, toMysql(nextStepAt(steps, nextIndex, now)), e.id, e.workspace_id]);
  return { state: 'active', sent: out.status, next_step: nextIndex };
}
export async function runDue({ now = new Date(), limit = 100 } = {}) {
  const due = await q("SELECT e.* FROM crm_sequence_enrollments e JOIN crm_sequences s ON s.id=e.sequence_id AND s.workspace_id=e.workspace_id AND s.status='active' WHERE e.state='active' AND e.next_at IS NOT NULL AND e.next_at<=? ORDER BY e.next_at, e.id LIMIT ?", [toMysql(now), limit]);
  const tally = { due: due.length, sent: 0, replied: 0, stopped: 0, done: 0 };
  for (const e of due) {
    // Claim it first, so a second tick (or a second server) cannot send the same step twice; the success path moves next_at on.
    const claim = await q("UPDATE crm_sequence_enrollments SET next_at=? WHERE id=? AND workspace_id=? AND state='active' AND next_at<=?", [toMysql(new Date(now.getTime() + 15 * 60000)), e.id, e.workspace_id, toMysql(now)]);
    if (!claim.affectedRows) continue;
    try {
      const r = await runOne(e, { now });
      if (r.skipped) continue; // paused in the meantime: it is due again in 15 minutes
      if (r.sent) tally.sent += 1;
      if (r.state === 'replied') tally.replied += 1; else if (r.state === 'stopped') tally.stopped += 1; else if (r.state === 'done') tally.done += 1;
    } catch (err) {
      await end(e, 'stopped', `Error: ${String(err.message).slice(0, 100)}`).catch(() => {});
      tally.stopped += 1;
    }
  }
  return tally;
}
export async function ensureSequenceJob() {
  try { return await enqueue(SEQUENCE_JOB, { key: SEQUENCE_JOB }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
registerJob(SEQUENCE_JOB, async () => {
  const last = await runDue();
  return { done: false, next: new Date(Date.now() + TICK_MINUTES * 60000), payload: { key: SEQUENCE_JOB, last } };
});
