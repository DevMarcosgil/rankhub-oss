// test/field.checklists.test.js — checklist templates and per-job checklists (migration 088) through the HTTP tool
// pages and the store, same harness as test/field.store.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const logOf = jobId => q("SELECT kind, said FROM field_log WHERE job_id=? AND kind='checklist' ORDER BY id", [jobId]);

test('migration 088 creates the four checklist tables with stable item ids and a photo stage', async () => {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'field_checklist%'")).map(r => r.t || r.TABLE_NAME).sort();
  assert.deepEqual(tables, ['field_checklist_items', 'field_checklist_template_items', 'field_checklist_templates', 'field_checklists']);
  const cols = await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty, extra AS x FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_checklist_items'");
  const by = Object.fromEntries(cols.map(r => [r.c, r]));
  assert.match(by.id.x, /auto_increment/i);
  assert.match(by.id.ty, /bigint/i);
  assert.equal(by.job_id, undefined, 'items hang off a checklist, not a job');
  assert.equal(by.required_photo_stage.n, 'YES');
  assert.match(by.required_photo_stage.ty, /^enum\('before','during','after','damage','materials','other'\)$/i);
  for (const c of ['checklist_id', 'position', 'text', 'done', 'done_by', 'done_at', 'note']) assert.ok(by[c], c);
  const lists = Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_checklists'")).map(r => [r.c, r.n]));
  assert.equal(lists.job_id, 'NO', 'a checklist always belongs to a job');
  assert.equal(lists.template_id, 'YES');
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '088_field_checklists%'"));
});

test('templates: create (editor rows), edit replaces items, archive hides, restore brings back; starters seed once', async () => {
  const a = await tenant('owner-a@example.com');
  const made = await a.must('checklists', { action: 'create-template', name: 'Gutter install', item_text: ['Measure fascia', '', 'Hang gutters', 'Photograph the run'], item_stage: ['', '', '', 'after'] });
  assert.equal(made.items, 3, 'blank rows are dropped');
  let page = await a.read('checklists');
  assert.equal(page.extra.templates.length, 1);
  const t = page.extra.templates[0];
  assert.deepEqual(t.items.map(i => [i.position, i.text, i.required_photo_stage]), [[1, 'Measure fascia', null], [2, 'Hang gutters', null], [3, 'Photograph the run', 'after']]);
  assert.equal(t.used, 0);
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'Empty', item_text: ['', ''] })).statusCode, 400, 'at least one item');
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'Bad stage', item_text: ['x'], item_stage: ['selfie'] })).statusCode, 400);

  await a.must('checklists', { action: 'update-template', template_id: t.id, name: 'Gutter install v2', items: 'Measure fascia\nOrder material\nHang gutters' });
  const edited = (await a.read('checklists', `&template=${t.id}`)).extra.editing;
  assert.equal(edited.name, 'Gutter install v2');
  assert.deepEqual(edited.items.map(i => i.text), ['Measure fascia', 'Order material', 'Hang gutters']);

  await a.must('checklists', { action: 'archive-template', template_id: t.id });
  assert.equal((await a.read('checklists')).extra.templates.length, 0);
  assert.equal((await a.read('checklists', '&archived=1')).extra.templates.length, 1);
  assert.equal((await a.act('checklists', { action: 'update-template', template_id: t.id, name: 'X', items: 'y' })).statusCode, 409, 'archived templates are read-only');
  await a.must('checklists', { action: 'restore-template', template_id: t.id });
  assert.equal((await a.read('checklists')).extra.templates.length, 1);

  const seeded = await a.must('checklists', { action: 'seed-starters' });
  assert.deepEqual(seeded.created, ['Roof inspection', 'Tear-off day', 'Final walkthrough']);
  page = await a.read('checklists');
  assert.equal(page.extra.templates.length, 4);
  const inspection = page.extra.templates.find(x => x.name === 'Roof inspection');
  assert.equal(inspection.items.length, 8);
  assert.equal(inspection.items[0].required_photo_stage, 'before');
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Templates', 4], ['Checklists on jobs', 0], ['Items left', 0]]);
  const again = await a.must('checklists', { action: 'seed-starters' });
  assert.deepEqual(again, { created: [], skipped: 3 }, 'pressing the button twice adds nothing');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_checklist_templates')).n), 4);
  for (const s of field.STARTER_TEMPLATES) for (const [text] of s.items) assert.doesNotMatch(text, /\$|\d{3,}/, 'starter items carry no prices or numbers');
});

test('a checklist added to a job copies the template items (and the photo stage); edits to the template do not follow', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  await a.must('checklists', { action: 'seed-starters' });
  const tpl = (await a.read('checklists')).extra.templates.find(t => t.name === 'Tear-off day');
  const added = await a.must('job', { action: 'add-checklist', job_id: job.id, template_id: tpl.id });
  assert.equal(added.items, 8);
  let rec = (await a.read('job', `&job=${job.id}&tab=checklists`)).extra.record;
  assert.equal(rec.checklists.length, 1);
  const cl = rec.checklists[0];
  assert.equal(cl.name, 'Tear-off day');
  assert.equal(Number(cl.template_id), tpl.id);
  assert.deepEqual(cl.items.map(i => i.text), tpl.items.map(i => i.text));
  assert.deepEqual(cl.items.map(i => i.required_photo_stage), tpl.items.map(i => i.required_photo_stage));
  assert.ok(cl.items.some(i => i.required_photo_stage === 'materials'), 'the stage travels with the copy');
  assert.deepEqual(cl.progress, { done: 0, total: 8, label: '0/8' });
  assert.deepEqual(rec.checklist_progress, { done: 0, total: 8, label: '0/8' });
  assert.equal((await a.read('checklists')).extra.templates.find(t => t.id === tpl.id).used, 1);

  await a.must('checklists', { action: 'update-template', template_id: tpl.id, name: 'Tear-off day', items: 'Only one step now' });
  rec = (await a.read('job', `&job=${job.id}`)).extra.record;
  assert.equal(rec.checklists[0].items.length, 8, 'the job keeps its copy');

  const blank = await a.must('job', { action: 'add-checklist', job_id: job.id, name: 'Punch list', items: 'Touch up paint\n\nHaul the ladder back' });
  assert.equal(blank.items, 2);
  assert.equal((await a.act('job', { action: 'add-checklist', job_id: job.id, items: 'no name' })).statusCode, 400);
  const log = await logOf(job.id);
  assert.match(log[0].said, /Checklist "Tear-off day" added \(8 items, from template\)/);
  assert.match(log[1].said, /Checklist "Punch list" added \(2 items\)/);
});

test('checking an item stamps done_by/done_at, counts progress, guards expected_done, and logs; notes, add and remove too', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ann Lee' });
  await a.must('job', { action: 'add-checklist', job_id: job.id, name: 'Punch list', items: 'Flashing\nRidge cap\nClean up' });
  const rec = () => a.read('job', `&job=${job.id}&tab=checklists`).then(r => r.extra.record);
  let cl = (await rec()).checklists[0];
  const [first, second] = cl.items;
  const t1 = await a.must('job', { action: 'toggle-item', item_id: first.id, done: '1', expected_done: '0' });
  assert.equal(t1.changed, true);
  const row = await one('SELECT done, done_by, done_at FROM field_checklist_items WHERE id=?', [first.id]);
  assert.equal(Number(row.done), 1);
  assert.equal(row.done_by, a.userId);
  assert.ok(row.done_at instanceof Date);
  cl = (await rec()).checklists[0];
  assert.deepEqual(cl.progress, { done: 1, total: 3, label: '1/3' });
  assert.ok(cl.items[0].done_at_et, 'done time shown in Eastern');
  assert.equal((await a.act('job', { action: 'toggle-item', item_id: first.id, done: '1', expected_done: '0' })).statusCode, 409, 'a second phone with a stale box is refused');
  const same = await a.must('job', { action: 'toggle-item', item_id: first.id, done: '1' });
  assert.equal(same.changed, false, 'checking a checked box without a guard is a no-op');
  await a.must('job', { action: 'toggle-item', item_id: second.id, done: 1 });
  await a.must('job', { action: 'toggle-item', item_id: first.id, done: '0', expected_done: '1' });
  const undone = await one('SELECT done, done_by, done_at FROM field_checklist_items WHERE id=?', [first.id]);
  assert.deepEqual([Number(undone.done), undone.done_by, undone.done_at], [0, null, null]);
  assert.equal((await rec()).checklist_progress.label, '1/3');
  assert.equal((await a.act('job', { action: 'toggle-item', item_id: first.id, done: 'maybe' })).statusCode, 400);

  await a.must('job', { action: 'note-item', item_id: second.id, note: 'Used the spare caps' });
  const added = await a.must('job', { action: 'add-item', checklist_id: cl.id, text: 'Photograph the ridge', required_photo_stage: 'after' });
  assert.ok(added.id);
  cl = (await rec()).checklists[0];
  assert.equal(cl.items.length, 4);
  assert.equal(cl.items[3].position, 4);
  assert.equal(cl.items[3].required_photo_stage, 'after');
  assert.equal(cl.items[1].note, 'Used the spare caps');
  assert.equal((await a.act('job', { action: 'add-item', checklist_id: cl.id, text: 'x', required_photo_stage: 'blurry' })).statusCode, 400);
  await a.must('job', { action: 'remove-item', item_id: second.id });
  assert.equal((await rec()).checklist_progress.label, '0/3');
  const board = await a.read('board');
  assert.deepEqual(board.extra.checklist_progress[job.id], { done: 0, total: 3, label: '0/3' });
  await a.must('job', { action: 'remove-checklist', checklist_id: cl.id });
  assert.equal((await rec()).checklists.length, 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_checklist_items')).n), 0, 'items go with the checklist');
  const said = (await logOf(job.id)).map(l => l.said);
  assert.match(said[1], /^Done: Punch list > Flashing$/);
  assert.match(said[3], /^Undone: Punch list > Flashing$/);
  assert.match(said[4], /^Note on Punch list > Ridge cap: Used the spare caps$/);
  assert.match(said[5], /^Added to Punch list: Photograph the ridge$/);
  assert.match(said[6], /^Removed from Punch list: Ridge cap \(was done\)$/);
  assert.match(said[7], /^Removed checklist "Punch list" \(0\/3 done\)$/);

  await a.must('job', { action: 'add-checklist', job_id: job.id, name: 'After archive', items: 'x' });
  const item = await one('SELECT id FROM field_checklist_items ORDER BY id DESC LIMIT 1');
  await a.must('job', { action: 'archive', job_id: job.id });
  assert.equal((await a.act('job', { action: 'toggle-item', item_id: item.id, done: '1' })).statusCode, 409, 'archived jobs are read-only');
  await assert.rejects(field.setChecklistItemDone(a.scope, { item_id: item.id, done: 1, source: 'fax' }), { statusCode: 400 });
});

test('project scoping: a job in another project or workspace never sees or touches the other side\'s templates and checklists', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  await a.must('checklists', { action: 'seed-starters' });
  const tplA = (await a.read('checklists')).extra.templates[0];
  const jobA = await a.must('board', { action: 'create', customer_name: 'Private A' });
  await a.must('job', { action: 'add-checklist', job_id: jobA.id, template_id: tplA.id });
  const itemA = await one('SELECT id, checklist_id FROM field_checklist_items ORDER BY id LIMIT 1');
  assert.equal((await b.read('checklists')).extra.templates.length, 0);
  assert.equal((await b.read('checklists')).extra.job_checklists.length, 0);
  const jobB = await b.must('board', { action: 'create', customer_name: 'Private B' });
  assert.equal((await b.act('job', { action: 'add-checklist', job_id: jobB.id, template_id: tplA.id })).statusCode, 404, 'another project\'s template is invisible');
  assert.equal((await b.act('job', { action: 'toggle-item', item_id: itemA.id, done: '1' })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'add-item', checklist_id: itemA.checklist_id, text: 'sneak' })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'remove-checklist', checklist_id: itemA.checklist_id })).statusCode, 404);
  assert.equal((await b.act('checklists', { action: 'update-template', template_id: tplA.id, name: 'Taken', items: 'x' })).statusCode, 404);
  assert.equal((await b.act('checklists', { action: 'archive-template', template_id: tplA.id })).statusCode, 404);
  assert.equal((await b.b.get(`/field/checklists?format=json&project=${b.projectId}&template=${tplA.id}`)).statusCode, 404);
  assert.equal(Number((await one('SELECT done FROM field_checklist_items WHERE id=?', [itemA.id])).done), 0);
  assert.equal((await one('SELECT name FROM field_checklist_templates WHERE id=?', [tplA.id])).name, tplA.name);

  // A second project inside workspace A: same owner, still fenced by project.
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Brand 2', 'second.example'])).insertId;
  const r = await a.b.get(`/field/checklists?format=json&project=${p2}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().extra.templates.length, 0);
  const jobP2 = await a.b.post(`/field/board?format=json&project=${p2}`, { action: 'create', customer_name: 'Other Brand' });
  assert.equal(jobP2.statusCode, 200);
  assert.equal((await a.b.post(`/field/job?format=json&project=${p2}`, { action: 'add-checklist', job_id: jobP2.json().result.id, template_id: tplA.id })).statusCode, 404);
  assert.equal((await a.read('checklists')).extra.job_checklists.length, 1, 'project A still has exactly its one checklist');
});

test('job page renders the Checklists tab, the templates page renders, the board shows n/m, and the API tool is read-only', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Pruitt' });
  await a.must('checklists', { action: 'seed-starters' });
  const tpl = (await a.read('checklists')).extra.templates.find(t => t.name === 'Final walkthrough');
  await a.must('job', { action: 'add-checklist', job_id: job.id, template_id: tpl.id });
  // r11 BUG-023: the starter's first item needs an "after" photo, so one is on the job before it is checked off.
  const item = await one('SELECT id, required_photo_stage FROM field_checklist_items ORDER BY id LIMIT 1');
  if (item.required_photo_stage) await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage) VALUES (?,?,?,UUID(),?)', [a.scope.workspaceId, a.projectId, job.id, item.required_photo_stage]);
  await a.must('job', { action: 'toggle-item', item_id: item.id, done: '1' });

  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=checklists`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Checklists 1\/8/, 'tab label carries the progress');
  assert.match(page.body, /<h3>Final walkthrough <span class="chip ">1\/8<\/span><\/h3>/);
  assert.match(page.body, /name="action" value="toggle-item"/);
  assert.match(page.body, /<input type="checkbox" checked onchange="this.form.submit\(\)"/);
  assert.match(page.body, /name="expected_done" value="1"><input type="hidden" name="done" value="0"/, 'a checked box posts undone with the guard');
  assert.match(page.body, /photo: after/);
  assert.match(page.body, /Add from template/);
  assert.match(page.body, /data-rh-confirm="Remove this whole checklist\?/);
  assert.match(page.body, /name="action" value="add-item"/);
  const overview = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}`);
  assert.doesNotMatch(overview.body, /name="action" value="toggle-item"/, 'the section lives on its own tab');

  const tplPage = await a.b.get(`/field/checklists?project=${a.projectId}`);
  assert.equal(tplPage.statusCode, 200);
  assert.match(tplPage.body, /Roof inspection/);
  assert.match(tplPage.body, /Starter templates/);
  assert.match(tplPage.body, /name="item_text"/);
  assert.match(tplPage.body, /<option value="damage"/);
  assert.match(tplPage.body, /href="\/field\/checklists/, 'linked from the Jobs nav');
  assert.match(tplPage.body, new RegExp(`job=${job.id}&(amp;)?tab=checklists`), 'checklists on jobs link back to the job');
  const edit = await a.b.get(`/field/checklists?project=${a.projectId}&template=${tpl.id}`);
  assert.match(edit.body, /Edit template: Final walkthrough/);
  assert.match(edit.body, /<option value="after" selected>/);

  const board = await a.b.get(`/field/board?project=${a.projectId}`);
  assert.match(board.body, /title="Checklist items done">1\/8</);

  const { toolList, runTool } = await import('../src/api/tools.js');
  assert.ok(toolList().find(x => x.key === 'field/checklists')?.handler, 'exposed over REST/MCP like every ia.js tool');
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [a.workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [a.userId]);
  const auth = { user, workspace: ws };
  const r = await runTool({ auth, toolkit: 'field', slug: 'checklists', args: { project: a.projectId } });
  assert.equal(r.status, 200);
  assert.equal(r.body.extra.templates.length, 3);
  assert.equal(r.body.extra.job_checklists[0].progress.label, '1/8');
  assert.equal(r.body.spend.run, false);
  const refused = await runTool({ auth, toolkit: 'field', slug: 'checklists', args: { project: a.projectId, action: 'seed-starters' } });
  assert.equal(refused.status, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_checklist_templates')).n), 3, 'without run:true the API never writes');
});
