// test/r19-photos-automations.test.js — CompanyCam completion (2026-11-29): Assistant Automations
// (migration 523), the register's last buildable partial. Per-workspace rules: WHEN photo_uploaded /
// photo_tagged, IF stage / tag / job work_type conditions match, THEN one internal action (apply_tag,
// set_stage, create_task, create_note). No external sending exists. Pure matching is tested without a
// DB (ruleMatches is imported lazily inside the DB tests so this file still loads its pure cases when
// no test DB is present — the DB cases assert dbAvailable, like r17).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { ruleMatches } from '../src/field/photo-automations.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const auto = await import('../src/field/photo-automations.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

async function tenant(email = 'auto@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'brand.example']);
  return { scope: { workspaceId, projectId: p.insertId, userId }, pid: p.insertId };
}
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let seq = 0;
async function addPhoto(t, job, stage = 'damage') {
  seq += 1;
  return photos.insertPhoto(t.scope, { client_uuid: uuid(seq), job_id: job.id, stage, kind: 'photo' });
}

// ---------- pure matching ----------
test('ruleMatches: trigger, stage, tag (case-insensitive) and work_type conditions', () => {
  const rule = { enabled: 1, trigger_event: 'photo_uploaded', condition_stage: 'damage', condition_tag: 'Roof', condition_work_type: 'Repair' };
  assert.equal(ruleMatches(rule, { trigger: 'photo_uploaded', stage: 'damage', tags: ['roof'], work_type: 'Repair' }), true);
  assert.equal(ruleMatches(rule, { trigger: 'photo_tagged', stage: 'damage', tags: ['roof'], work_type: 'Repair' }), false);
  assert.equal(ruleMatches(rule, { trigger: 'photo_uploaded', stage: 'before', tags: ['roof'], work_type: 'Repair' }), false);
  assert.equal(ruleMatches(rule, { trigger: 'photo_uploaded', stage: 'damage', tags: [], work_type: 'Repair' }), false);
  assert.equal(ruleMatches(rule, { trigger: 'photo_uploaded', stage: 'damage', tags: ['roof'], work_type: 'Reroof' }), false);
  assert.equal(ruleMatches({ ...rule, enabled: 0 }, { trigger: 'photo_uploaded', stage: 'damage', tags: ['roof'], work_type: 'Repair' }), false);
  assert.equal(ruleMatches({ enabled: 1, trigger_event: 'photo_tagged' }, { trigger: 'photo_tagged', stage: 'after', tags: [], work_type: null }), true);
});

// ---------- CRUD ----------
test('rule create/list/update/delete, scoped and validated', async () => {
  const t = await tenant();
  const rule = await auto.createRule(t.scope, { name: 'Tag damage', trigger_event: 'photo_uploaded', condition_stage: 'damage', action_type: 'apply_tag', action_tag: 'Damage' });
  assert.ok(rule.id); assert.equal(rule.enabled, true);
  assert.equal((await auto.listRules(t.scope)).length, 1);
  const other = await tenant('auto2@example.com');
  assert.equal((await auto.listRules(other.scope)).length, 0, 'rules are per workspace/project');
  const upd = await auto.updateRule(t.scope, { id: rule.id, enabled: 0, name: 'Tag damage v2' });
  assert.equal(upd.enabled, false); assert.equal(upd.name, 'Tag damage v2'); assert.equal(upd.action_tag, 'Damage', 'unsent fields keep their values');
  await assert.rejects(() => auto.createRule(t.scope, { name: 'Bad', trigger_event: 'photo_uploaded', action_type: 'apply_tag' }), /action_tag/);
  await assert.rejects(() => auto.createRule(t.scope, { name: 'Bad', trigger_event: 'emailed', action_type: 'apply_tag', action_tag: 'X' }), /Trigger/);
  assert.deepEqual(await auto.deleteRule(t.scope, { id: rule.id }), { id: rule.id, deleted: true });
  assert.equal((await auto.listRules(t.scope)).length, 0);
});

// ---------- firing ----------
test('upload event fires a matching rule: tag applied and execution logged', async () => {
  const t = await tenant('fire@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Fire Fran', address: '1 Spark St' });
  await auto.createRule(t.scope, { name: 'Tag damage', trigger_event: 'photo_uploaded', condition_stage: 'damage', action_type: 'apply_tag', action_tag: 'Needs Review' });
  const ph = await addPhoto(t, job, 'damage');
  const tags = await q('SELECT tg.name FROM field_photo_tags pt JOIN field_tags tg ON tg.id=pt.tag_id WHERE pt.photo_id=?', [ph.id]);
  assert.deepEqual(tags.map(x => x.name), ['Needs Review']);
  const runs = await auto.listExecutions(t.scope);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'fired'); assert.equal(runs[0].photo_id, ph.id); assert.equal(runs[0].trigger_event, 'photo_uploaded');
});

test('tag event fires: set_stage applies when the tagged photo gains the condition tag', async () => {
  const t = await tenant('tagfire@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Tag Ted', address: '2 Label Ave' });
  await auto.createRule(t.scope, { name: 'Roof means after', trigger_event: 'photo_tagged', condition_tag: 'Roof', action_type: 'set_stage', action_stage: 'after' });
  const ph = await addPhoto(t, job, 'before');
  const tag = await photos.upsertTag(t.scope, { name: 'Roof' });
  await photos.tagPhotos(t.scope, { ids: [ph.id], tag_ids: [tag.id] });
  const row = await one('SELECT stage FROM field_photos WHERE id=?', [ph.id]);
  assert.equal(row.stage, 'after');
  const runs = await auto.listExecutions(t.scope);
  assert.equal(runs.length, 1); assert.equal(runs[0].trigger_event, 'photo_tagged');
});

test('non-matching condition does not fire and nothing is logged', async () => {
  const t = await tenant('nomatch@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'No Match Ned', address: '3 Miss Rd' });
  await auto.createRule(t.scope, { name: 'Only after', trigger_event: 'photo_uploaded', condition_stage: 'after', action_type: 'apply_tag', action_tag: 'Done' });
  const ph = await addPhoto(t, job, 'before');
  assert.equal((await q('SELECT photo_id FROM field_photo_tags WHERE photo_id=?', [ph.id])).length, 0);
  assert.equal((await auto.listExecutions(t.scope)).length, 0);
});

test('disabled rule does not fire', async () => {
  const t = await tenant('off@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Off Olive', address: '4 Quiet Ln' });
  await auto.createRule(t.scope, { name: 'Off rule', trigger_event: 'photo_uploaded', action_type: 'apply_tag', action_tag: 'Nope', enabled: 0 });
  const ph = await addPhoto(t, job, 'damage');
  assert.equal((await q('SELECT photo_id FROM field_photo_tags WHERE photo_id=?', [ph.id])).length, 0);
  assert.equal((await auto.listExecutions(t.scope)).length, 0);
});

test('create_task and create_note actions land on the job (internal only)', async () => {
  const t = await tenant('tasknote@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Task Tara', address: '5 Chore Blvd' });
  await auto.createRule(t.scope, { name: 'Task on damage', trigger_event: 'photo_uploaded', condition_stage: 'damage', action_type: 'create_task', action_title: 'Inspect the damage photo' });
  await auto.createRule(t.scope, { name: 'Note on damage', trigger_event: 'photo_uploaded', condition_stage: 'damage', action_type: 'create_note', action_title: 'Damage photo arrived' });
  const ph = await addPhoto(t, job, 'damage');
  const tasks = await q('SELECT title FROM crm_tasks WHERE workspace_id=? AND job_id=?', [t.scope.workspaceId, job.id]);
  assert.deepEqual(tasks.map(x => x.title), ['Inspect the damage photo']);
  const notes = await q("SELECT said FROM field_log WHERE job_id=? AND kind='automation'", [job.id]);
  assert.equal(notes.length, 1); assert.match(notes[0].said, /Damage photo arrived/);
  assert.equal((await auto.listExecutions(t.scope)).filter(r => r.status === 'fired').length, 2);
  assert.ok(ph.id);
});

test('work_type condition gates firing on the job type', async () => {
  const t = await tenant('type@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Type Ty', address: '6 Kind Ct' });
  await q("UPDATE field_jobs SET work_type='Repair' WHERE id=?", [job.id]);
  await auto.createRule(t.scope, { name: 'Reroof only', trigger_event: 'photo_uploaded', condition_work_type: 'Reroof', action_type: 'apply_tag', action_tag: 'Wrong' });
  await auto.createRule(t.scope, { name: 'Repair rule', trigger_event: 'photo_uploaded', condition_work_type: 'Repair', action_type: 'apply_tag', action_tag: 'Right' });
  const ph = await addPhoto(t, job, 'before');
  const tags = await q('SELECT tg.name FROM field_photo_tags pt JOIN field_tags tg ON tg.id=pt.tag_id WHERE pt.photo_id=?', [ph.id]);
  assert.deepEqual(tags.map(x => x.name), ['Right']);
});
