// test/r13-photos.ai-proposals.test.js — round 13, track 6 (CC #83/#84): AI checklists and AI to-dos.
// The model (stubbed Anthropic API: no key, no spend) proposes items from the job's photo thumbnails and notes; the Photo
// AI page shows them as read-back cards and NOTHING is written to checklists or tasks until a person confirms. Confirm
// writes only the ticked (and edited) items, through the existing field/job handlers (runTool). Zero calls on GET; a
// crew (jobs.view) cannot propose or confirm; an assigned-only lead cannot reach another job. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');
const crm = await import('../src/crm/store.js');

const calls = [];
let reply = '["Check flashing at the chimney", "Photo the ridge vent after install", "Clear debris from the gutters"]';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith('https://api.anthropic.com/')) {
    calls.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ model: 'claude-fable-5-1', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }], usage: { input_tokens: 1200, output_tokens: 90 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, init);
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); calls.length = 0; reply = '["Check flashing at the chimney", "Photo the ridge vent after install", "Clear debris from the gutters"]'; });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS proposals' });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'proposals.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const contact = await crm.createContactTx(scope, { name: 'Zinnia Zelda', email: 'zz@example.com' });
  const job = await field.createJobTx(scope, { customer_name: 'Zinnia Zelda', contact_id: contact.id });
  await q('UPDATE field_jobs SET contact_id=? WHERE id=?', [contact.id, job.id]);
  for (const stage of ['before', 'during']) await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage, thumb: JPEG, caption: `${stage} shot` });
  return { scope, pid: p.insertId, job, userId, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}
const post = (u, fields) => u.b.post('/field/photo-ai', fields);
const counts = async (t) => ({
  lists: Number((await one('SELECT COUNT(*) AS n FROM field_checklists WHERE project_id=?', [t.pid])).n),
  items: Number((await one('SELECT COUNT(*) AS n FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE c.project_id=?', [t.pid])).n),
  tasks: Number((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE project_id=?', [t.pid])).n),
});

test('GET: the suggestion buttons and cost show; no model call', async () => {
  const t = await tenant();
  const r = await t.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.body.includes('Suggest checklist items') && r.body.includes('Suggest to-dos'));
  assert.match(r.body, /Estimated cost: up to \$0\.\d+ \(2 photos/);
  assert.equal(calls.length, 0);
});

test('propose shows read-back cards and writes nothing; Confirm writes only the ticked, edited items as a checklist', async () => {
  const t = await tenant();
  const before = await counts(t);
  const r = await post(t, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'checklist' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].messages[0].content.filter(c => c.type === 'image').length, 2, 'thumbnails read');
  assert.ok(r.body.includes('Check flashing at the chimney') && r.body.includes('Confirm and add to'), 'read-back card');
  assert.deepEqual(await counts(t), before, 'nothing written before Confirm');
  const prop = await one('SELECT * FROM field_ai_proposals WHERE project_id=?', [t.pid]);
  assert.equal(prop.status, 'proposed');

  const c = await post(t, { project: String(t.pid), action: 'confirm-proposal', job_id: String(t.job.id), proposal_id: String(prop.id), pick: ['0', '2'], text: ['Check step flashing at the chimney', 'ignored', ''], checklist_name: 'Roof walk' });
  assert.equal(c.statusCode, 200, c.body);
  assert.match(c.body, /2 saved to the job/);
  const after1 = await counts(t);
  assert.equal(after1.lists, before.lists + 1); assert.equal(after1.items, before.items + 2);
  const items = (await q('SELECT i.text FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE c.project_id=? AND c.name=? ORDER BY i.position', [t.pid, 'Roof walk'])).map(x => x.text);
  assert.deepEqual(items, ['Check step flashing at the chimney', 'Clear debris from the gutters'], 'edited text kept, unticked item skipped');
  assert.equal((await one('SELECT status FROM field_ai_proposals WHERE id=?', [prop.id])).status, 'confirmed');
  const again = await post(t, { project: String(t.pid), action: 'confirm-proposal', job_id: String(t.job.id), proposal_id: String(prop.id) });
  assert.equal(again.statusCode, 409, 'a proposal is confirmed once');
  assert.equal(calls.length, 1, 'Confirm makes no AI call');
});

test('to-dos confirm through the job task handler; dismiss writes nothing', async () => {
  const t = await tenant();
  reply = '- Order ridge cap\n- Call the customer about the skylight';
  await post(t, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'tasks' });
  const prop = await one('SELECT * FROM field_ai_proposals WHERE project_id=?', [t.pid]);
  assert.deepEqual(JSON.parse(prop.items), ['Order ridge cap', 'Call the customer about the skylight'], 'a plain list parses too');
  const c = await post(t, { project: String(t.pid), action: 'confirm-proposal', job_id: String(t.job.id), proposal_id: String(prop.id), pick: ['1'] });
  assert.equal(c.statusCode, 200, c.body);
  const tasks = await q('SELECT title, job_id FROM crm_tasks WHERE project_id=?', [t.pid]);
  assert.deepEqual(tasks.map(x => x.title), ['Call the customer about the skylight']);
  assert.equal(Number(tasks[0].job_id), Number(t.job.id));

  await post(t, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'tasks' });
  const p2 = await one("SELECT * FROM field_ai_proposals WHERE project_id=? AND status='proposed'", [t.pid]);
  const before = await counts(t);
  const d = await post(t, { project: String(t.pid), action: 'dismiss-proposal', job_id: String(t.job.id), proposal_id: String(p2.id) });
  assert.equal(d.statusCode, 200, d.body);
  assert.equal((await one('SELECT status FROM field_ai_proposals WHERE id=?', [p2.id])).status, 'dismissed');
  assert.deepEqual(await counts(t), before);
});

test('a crew (jobs.view) can neither propose nor confirm; an assigned-only lead gets 404 on another job', async () => {
  const t = await tenant();
  await post(t, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'checklist' });
  const prop = await one('SELECT * FROM field_ai_proposals WHERE project_id=?', [t.pid]);
  const n = calls.length;
  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  const r1 = await post(crew, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'checklist' });
  assert.equal(r1.statusCode, 403, r1.body);
  const r2 = await post(crew, { project: String(t.pid), action: 'confirm-proposal', job_id: String(t.job.id), proposal_id: String(prop.id) });
  assert.equal(r2.statusCode, 403);
  const lead = await member(t, 'lead@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  const r3 = await post(lead, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'tasks' });
  assert.equal(r3.statusCode, 404);
  const r4 = await post(lead, { project: String(t.pid), action: 'confirm-proposal', proposal_id: String(prop.id) });
  assert.equal(r4.statusCode, 404, 'a proposal on an unassigned job looks missing');
  assert.equal(calls.length, n, 'no AI spend on refused requests');
  assert.equal((await counts(t)).items, 0);
});

test('notes reach the model with money masked for a role without money.view', async () => {
  const t = await tenant();
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said) VALUES (?,?,?,'note',?)", [t.scope.workspaceId, t.pid, t.job.id, 'Customer approved the $4,200 quote; chimney leaks.']);
  const lead = await member(t, 'lead2@example.com', ['jobs.view', 'jobs.edit']);
  await post(lead, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'tasks' });
  const text = JSON.stringify(calls.at(-1));
  assert.ok(text.includes('chimney leaks'), 'the note was read');
  assert.ok(!text.includes('4,200'), 'the amount never left for the model');
  await post(t, { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'tasks' });
  assert.ok(JSON.stringify(calls.at(-1)).includes('4,200'), 'the owner (money.view) sends it as written');
});
