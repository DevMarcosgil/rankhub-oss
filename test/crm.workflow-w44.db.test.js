// test/crm.workflow-w44.db.test.js - GHL parity W4.4 against the test database (CI): the team notes saved on the draft (and dropped
// with the flag off), the Resolve errors list the builder saves with the draft, and the Issue Certificate step (its member and
// course checks, the second run, the dry run, the flag off, and another workspace or project). Invented data only; nothing is sent.
// Every read and write is also tried from a second workspace and from a second project of the same workspace.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const mem = await import('../src/memberships/workflow.js');
const courses = await import('../src/memberships/courses.js');
const members = await import('../src/memberships/members.js');
const access = await import('../src/memberships/access.js');

const FLAGS = ['workflowNotes', 'workflowResolveErrors', 'workflowIssueCertificate'];
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => {
  for (const k of FLAGS) config.crm[k] = false;
  await closePool();
});
beforeEach(async () => {
  await resetTables();
  for (const k of FLAGS) config.crm[k] = false;
});
const withFlags = (...keys) => { for (const k of keys) config.crm[k] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = (name, email2) => tx((db) => createContact(db, scope, { name, email: email2 }));
  const workflow = async (name, p2 = projectId, ws = workspaceId) => (await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft','{}','manual')", [ws, p2, name])).insertId;
  const run = (extra = {}) => ({ id: 1, seq: 0, workspace_id: workspaceId, project_id: projectId, workflow_id: 5, contact_id: null, company_id: null, record_id: null, context: '{}', ...extra });
  return { workspaceId, projectId, userId, scope, contact, workflow, run };
}
const count = async (sql, args = []) => Number((await one(sql, args)).n);

test('notes and the Resolve errors list: saved with the draft, the list lines up with the steps, nothing kept with the flag off', async () => {
  const a = await tenant('w44-notes@example.com');
  const wid = await a.workflow('Nurture');
  const body = (flagNotes) => ({ notes: flagNotes ? 'Team: check the tone first' : 'ignored', trigger: { type: '', filters: {} }, steps: [
    { id: 's1', type: 'add_note', config: { body: 'Hi' }, note: 'Why we add this' },
    { id: 's2', type: 'add_note', config: {} },
  ] });
  // flag off: the save is the old save (no notes, no list)
  let w = await wf.readWorkflow(a.scope, wid);
  let saved = await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: body(false) });
  assert.equal(saved.problem_list, undefined);
  assert.equal(saved.definition.notes, undefined);
  assert.equal(saved.definition.steps[0].note, undefined);
  // flag on: notes kept and the list names step 2 with its number
  withFlags('workflowNotes', 'workflowResolveErrors');
  w = await wf.readWorkflow(a.scope, wid);
  saved = await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: body(true) });
  assert.equal(saved.definition.notes, 'Team: check the tone first');
  assert.equal(saved.definition.steps[0].note, 'Why we add this');
  assert.ok(saved.problem_list.some((p) => p.step_id === 's2' && p.index === 2), JSON.stringify(saved.problem_list));
  assert.equal(saved.problem_list.some((p) => p.step_id === 's1'), false);
  const stored = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(stored.notes, 'Team: check the tone first');
  assert.equal(stored.steps[0].note, 'Why we add this');
  // the builder page's model carries the same list and the feature switches
  const model = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.ok(Array.isArray(model.problem_list) && model.problem_list.some((p) => p.step_id === 's2'));
  assert.equal(model.w44.workflowNotes, true);
});

test('the builder model has no W4.4 keys when every flag is off', async () => {
  const a = await tenant('w44-off@example.com');
  const wid = await a.workflow('Quiet');
  const model = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.equal('problem_list' in model, false);
  assert.equal('w44' in model, false);
});

test('notes and the list are the workflow of one workspace and one project: another workspace or project cannot read or change them', async () => {
  withFlags('workflowNotes', 'workflowResolveErrors');
  const a = await tenant('w44-iso-a@example.com');
  const b = await tenant('w44-iso-b@example.com');
  const wid = await a.workflow('Private');
  const w = await wf.readWorkflow(a.scope, wid);
  await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: { trigger: { type: '', filters: {} }, notes: 'secret team note', steps: [{ id: 's1', type: 'add_note', config: {}, note: 'x' }] } });
  const otherProject = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other', 'other.example']);
  const sameWsOtherProject = { ...a.scope, projectId: otherProject.insertId };
  for (const scope of [b.scope, sameWsOtherProject]) {
    await assert.rejects(() => wf.readWorkflow(scope, wid));
    await assert.rejects(() => wf.saveBuilder(scope, { workflow_id: wid, revision: w.revision, definition: { trigger: { type: '', filters: {} }, notes: 'changed', steps: [] } }));
    const list = await wf.listWorkflows(scope);
    assert.equal(list.some((x) => Number(x.id) === Number(wid)), false);
  }
  const stored = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(stored.notes, 'secret team note');
});

// ---------- Issue Certificate (D-A3-056) ----------
// A course the member holds through an offer; the step issues its certificate once, in-app only.
async function courseFor(a, title, offer = true) {
  const c = await courses.saveCourse(a.scope, { title });
  if (!offer) return { course: c, offer: null };
  const o = await access.saveOffer(a.scope, { title: `${title} offer`, course_ids: [c.id] });
  return { course: c, offer: o };
}
async function memberWith(a, name, mail, offerId = null) {
  const contact = await a.contact(name, mail);
  const m = await members.addMember(a.scope, { contact_id: contact.id });
  if (offerId) await tx((db) => access.grantOffer(db, a.scope, m.id, offerId, { source: 'staff' }));
  return { contact, member: m };
}
const certCount = (wsId, courseId) => count('SELECT COUNT(*) AS n FROM mem_credentials WHERE workspace_id=? AND kind=? AND course_id=? AND revoked_at IS NULL', [wsId, 'certificate', courseId]);
const runStep = (a, scope, contact, config, { dry = false } = {}) => tx((db) => mem.runMembershipAction(db, scope, a.run({ contact_id: contact.id, project_id: scope.projectId }), { id: 'c1', type: 'issue_certificate', config }, contact, { dry }));

test('Issue Certificate: off, the step does nothing; on, a member who holds the course gets one certificate, a second run changes nothing', async () => {
  const a = await tenant('w44-cert@example.com');
  const { course, offer } = await courseFor(a, 'Roof care basics');
  const { contact } = await memberWith(a, 'Ann Ray', 'ann.ray@example.com', offer.id);
  const cfg = { course_id: String(course.id) };
  // off: the runner hands the step back (null), so nothing is issued
  assert.equal(await runStep(a, a.scope, contact, cfg), null);
  assert.equal(await certCount(a.workspaceId, course.id), 0);
  withFlags('workflowIssueCertificate');
  const first = await runStep(a, a.scope, contact, cfg);
  assert.equal(first.outcome, 'ok', JSON.stringify(first));
  assert.equal(await certCount(a.workspaceId, course.id), 1);
  const again = await runStep(a, a.scope, contact, cfg);
  assert.equal(again.outcome, 'skipped');
  assert.equal(await certCount(a.workspaceId, course.id), 1);
  // in-app only: the step never writes a message (the notice is the member's own in-app notification)
});

test('Issue Certificate: a dry run writes nothing; a contact who is not a member or does not hold the course is skipped', async () => {
  withFlags('workflowIssueCertificate');
  const a = await tenant('w44-cert-skip@example.com');
  const { course, offer } = await courseFor(a, 'Gutter care');
  const { contact: held } = await memberWith(a, 'Holds It', 'holds@example.com', offer.id);
  const { contact: notHeld } = await memberWith(a, 'No Course', 'nocourse@example.com');
  const stranger = await a.contact('Stranger', 'stranger@example.com');
  const cfg = { course_id: String(course.id) };
  const dry = await runStep(a, a.scope, held, cfg, { dry: true });
  assert.equal(dry.outcome, 'ok');
  assert.equal(await certCount(a.workspaceId, course.id), 0);
  assert.equal((await runStep(a, a.scope, notHeld, cfg)).outcome, 'skipped');
  assert.equal((await runStep(a, a.scope, stranger, cfg)).outcome, 'skipped');
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_members WHERE workspace_id=? AND contact_id=?', [a.workspaceId, stranger.id]), 0, 'a skipped contact is not made a member');
  assert.equal(await certCount(a.workspaceId, course.id), 0);
});

test('Issue Certificate: another workspace or another project cannot issue this course or see its certificates', async () => {
  withFlags('workflowIssueCertificate');
  const a = await tenant('w44-cert-a@example.com');
  const b = await tenant('w44-cert-b@example.com');
  const { course, offer } = await courseFor(a, 'Attic insulation');
  const { contact: aMember } = await memberWith(a, 'A Member', 'amember@example.com', offer.id);
  const cfg = { course_id: String(course.id) };
  assert.equal((await runStep(a, a.scope, aMember, cfg)).outcome, 'ok');
  // workspace B: its own contact with the same email, asking for A's course number
  const bContact = await b.contact('B Member', 'amember@example.com');
  const bm = await members.addMember(b.scope, { contact_id: bContact.id });
  assert.ok(bm.id);
  const fromB = await runStep(b, b.scope, bContact, cfg);
  assert.equal(fromB.outcome, 'failed', JSON.stringify(fromB));
  assert.equal(await certCount(b.workspaceId, course.id), 0);
  // another project of workspace A: the course is not there either
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other', 'other.example']);
  const otherScope = { ...a.scope, projectId: other.insertId };
  const fromOtherProject = await runStep(a, otherScope, aMember, cfg);
  assert.notEqual(fromOtherProject.outcome, 'ok');
  assert.equal(await certCount(a.workspaceId, course.id), 1, 'still one certificate, and only in its own project');
});

test('Issue Certificate: a step with no course number fails with a plain reason and never runs', async () => {
  withFlags('workflowIssueCertificate');
  const a = await tenant('w44-cert-nonum@example.com');
  const contact = await a.contact('Nobody', 'nobody@example.com');
  const r = await runStep(a, a.scope, contact, {});
  assert.equal(r.outcome, 'failed');
  assert.match(r.detail, /course number/);
});

// ---------- fixes after the security review (fix 1, 2, 4, 5) ----------
test('notes saved with the flag on survive a save with the flag off; with the flag off they are not in the page model', async () => {
  const a = await tenant('w44-carry@example.com');
  const wid = await a.workflow('Carry');
  withFlags('workflowNotes');
  let w = await wf.readWorkflow(a.scope, wid);
  await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: { notes: 'keep the workflow note', trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hi' }, note: 'keep the step note' }] } });
  config.crm.workflowNotes = false;
  w = await wf.readWorkflow(a.scope, wid);
  const saved = await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: { trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hi, edited' } }] } });
  assert.equal(saved.definition.notes, 'keep the workflow note');
  assert.equal(saved.definition.steps[0].note, 'keep the step note');
  assert.equal(saved.definition.steps[0].config.body, 'Hi, edited', 'the rest of the save still lands');
  const model = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.equal(model.definition.notes, undefined, 'a flag-off page does not carry the workflow note');
  assert.equal(model.definition.steps[0].note, undefined, 'a flag-off page does not carry the step note');
  const stored = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(stored.notes, 'keep the workflow note');
  assert.equal(stored.steps[0].note, 'keep the step note');
  config.crm.workflowNotes = true;
  const back = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.equal(back.definition.steps[0].note, 'keep the step note', 'with the flag on again the note is there');
});

test('Issue Certificate: a certificate revoked by staff is not issued again; the skip says why', async () => {
  withFlags('workflowIssueCertificate');
  const a = await tenant('w44-revoke@example.com');
  const { course, offer } = await courseFor(a, 'Revoke me');
  const { contact } = await memberWith(a, 'Rae Voke', 'rae.voke@example.com', offer.id);
  const cfg = { course_id: String(course.id) };
  assert.equal((await runStep(a, a.scope, contact, cfg)).outcome, 'ok');
  const cred = await one('SELECT id FROM mem_credentials WHERE workspace_id=? AND course_id=? AND kind=?', [a.workspaceId, course.id, 'certificate']);
  await courses.revokeCredential(a.scope, { credential_id: cred.id });
  const again = await runStep(a, a.scope, contact, cfg);
  assert.equal(again.outcome, 'skipped', JSON.stringify(again));
  assert.match(again.detail, /revoked, so it was not issued again/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_credentials WHERE workspace_id=? AND course_id=?', [a.workspaceId, course.id]), 1, 'no second certificate row');
});

test('Issue Certificate: a course from another project or another workspace is refused at save and at publish', async () => {
  withFlags('workflowIssueCertificate');
  const a = await tenant('w44-course-a@example.com');
  const b = await tenant('w44-course-b@example.com');
  const own = await courses.saveCourse(a.scope, { title: 'Ours' });
  const theirs = await courses.saveCourse(b.scope, { title: 'Theirs' });
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other', 'other-course.example']);
  const elsewhere = await courses.saveCourse({ ...a.scope, projectId: other.insertId }, { title: 'Elsewhere' });
  const wid = await a.workflow('Courses');
  const def = (courseId) => ({ trigger: { type: 'contact_created', filters: {} }, steps: [{ id: 'c1', type: 'issue_certificate', config: { course_id: String(courseId) } }] });
  let w = await wf.readWorkflow(a.scope, wid);
  await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: def(own.id) });
  for (const bad of [theirs.id, elsewhere.id]) {
    w = await wf.readWorkflow(a.scope, wid);
    await assert.rejects(() => wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: def(bad) }), /is not a course in this project/);
  }
  const stored = JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  assert.equal(String(stored.steps[0].config.course_id), String(own.id), 'the refused save changed nothing');
  // publish checks again: a draft written around the save check is still refused
  await q('UPDATE crm_workflows SET draft_definition=? WHERE id=?', [JSON.stringify(def(theirs.id)), wid]);
  await assert.rejects(() => wf.publish(a.scope, { workflow_id: wid }), /is not a course in this project/);
});

test('team notes never leave a workspace by a snapshot: not in the export, not in an import', async () => {
  withFlags('workflowNotes');
  const { buildPayload, applyPayload } = await import('../src/agency/snapshots.js');
  const a = await tenant('w44-snap-a@example.com');
  const b = await tenant('w44-snap-b@example.com');
  const wid = await a.workflow('Snap');
  const w = await wf.readWorkflow(a.scope, wid);
  await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: { notes: 'snapshot secret note', trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hi' }, note: 'snapshot secret step' }] } });
  const exported = await buildPayload(a.workspaceId, a.projectId, ['workflows']);
  const text = JSON.stringify(exported);
  assert.ok(text.includes('"Snap"'), 'the workflow is in the export');
  assert.equal(text.includes('snapshot secret'), false, 'no note in the export');
  const payload = { format: 'rankhub-snapshot', version: 1, sections: { workflows: [{ name: 'Imported', folder: '', trigger_type: '', allow_reentry: 0, definition: { notes: 'import secret note', trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'add_note', config: { body: 'Hi' }, note: 'import secret step' }] } }] } };
  await applyPayload(payload, { workspaceId: b.workspaceId, projectId: b.projectId, sections: ['workflows'] });
  const row = await one("SELECT draft_definition FROM crm_workflows WHERE workspace_id=? AND project_id=? AND name='Imported'", [b.workspaceId, b.projectId]);
  assert.ok(row, 'the import created the workflow');
  assert.equal(row.draft_definition.includes('import secret'), false, 'no note comes in with an import');
});
