// test/field.checklists-time-extras.test.js — migration 097: conditional checklist items, text / number / photo kinds,
// checklist CSV, shared templates, the AI draft (stubbed client, never saved), the Time report and time reminders
// (in-app notices only). Same harness as test/field.checklists.test.js. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

delete process.env.ANTHROPIC_API_KEY;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { enqueue, tick } = await import('../src/jobs.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const extras = await import('../src/field/checklists-extra.js');
const tr = await import('../src/field/time-report.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); extras.deps.complete = (args) => { throw new Error(`real AI client called: ${JSON.stringify(args).slice(0, 80)}`); }; extras.deps.configured = () => false; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, { workspaceId: wid, userId: uid, projectName = 'Brand' } = {}) {
  let workspaceId = wid; let userId = uid;
  if (!workspaceId) ({ workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` }));
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, projectName, `${email.split('@')[0]}-${projectName.toLowerCase().replace(/\W+/g, '')}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const logOf = (jobId, kind) => q(`SELECT kind, said FROM field_log WHERE ${jobId == null ? 'job_id IS NULL' : 'job_id=?'} AND kind=? ORDER BY id`, jobId == null ? [kind] : [jobId, kind]);
const cols = async t => Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?", [t])).map(r => [r.c, r]));

test('migration 097: condition / kind / value on both item tables, shared + source on templates, reminders and notices tables', async () => {
  for (const t of ['field_checklist_template_items', 'field_checklist_items']) {
    const c = await cols(t);
    assert.ok(c.condition, `${t}.condition`);
    assert.equal(c.condition.n, 'YES');
    assert.match(c.condition.ty, /json|longtext/i, 'JSON (MySQL) or its MariaDB alias');
    assert.match(c.kind.ty, /^enum\('check','text','number','photo'(,'dropdown','date','paragraph')?\)$/i); // r12-jobs: 129 adds dropdown, date, paragraph
    assert.equal(String(c.kind.d).replace(/'/g, ''), 'check');
    assert.equal(c.value.n, 'YES');
    assert.match(c.value.ty, /text/i);
  }
  const t = await cols('field_checklist_templates');
  assert.equal(String(t.shared.d), '0');
  assert.equal(String(t.source.d).replace(/'/g, ''), 'manual');
  const r = await cols('field_time_reminders');
  for (const c of ['workspace_id', 'project_id', 'worker_id', 'kind', 'at_time', 'days', 'enabled', 'last_fired_at']) assert.ok(r[c], c);
  assert.equal(r.worker_id.n, 'YES');
  assert.match(r.kind.ty, /^enum\('clock_out','forgot_clock_in','weekly_submit'\)$/i);
  assert.match(r.at_time.ty, /^time/i);
  const n = await cols('field_notices');
  for (const c of ['workspace_id', 'project_id', 'job_id', 'worker_id', 'reminder_id', 'kind', 'text', 'href', 'read_at', 'created_at']) assert.ok(n[c], c);
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name='097_field_checklists_time_extras.sql'"));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_time_reminders')).n), 0, 'seeds nothing');
  // Older checklists keep working: a template item inserted the 088 way reads as a plain check item.
  const a = await tenant('owner-a@example.com');
  await a.must('checklists', { action: 'seed-starters' });
  const tpl = (await a.read('checklists')).extra.templates[0];
  assert.ok(tpl.items.every(i => i.kind === 'check' && i.condition === null));
  assert.equal(tpl.source, 'starter');
  assert.equal(tpl.shared, 0);
  assert.equal(tpl.owned, 1);
});

test('conditional items: hidden until the referenced item is done / not done / equals a value; progress counts visible items only; board agrees', async () => {
  const a = await tenant('owner-a@example.com');
  const made = await a.must('checklists', {
    action: 'create-template', name: 'Decking',
    item_text: ['Tear off to the deck', 'Rotten decking found?', '', 'Replace rotten decking', 'Count sheets replaced', 'Photograph the new decking'],
    item_kind: ['check', 'text', 'check', 'check', 'number', 'photo'],
    item_stage: ['', '', '', '', '', 'during'],
    // Row numbers refer to editor rows: row 3 is blank and dropped, so "row 2" stays #2 and the rest shift up.
    item_condition_item: ['', '1', '', '2', '4', '4'],
    item_condition_when: ['done', 'done', 'done', 'equals', 'done', 'done'],
    item_condition_value: ['', '', '', 'yes', '', ''],
  });
  assert.equal(made.items, 5);
  const tpl = (await a.read('checklists', `&template=${made.id}`)).extra.editing;
  assert.deepEqual(tpl.items.map(i => [i.position, i.kind, i.condition]), [
    [1, 'check', null], [2, 'text', { item_position: 1, when: 'done', value: '' }], [3, 'check', { item_position: 2, when: 'equals', value: 'yes' }],
    [4, 'number', { item_position: 3, when: 'done', value: '' }], [5, 'photo', { item_position: 3, when: 'done', value: '' }],
  ]);
  // Refusals: a row that depends on itself, on a blank row, or on a missing row; an unknown kind or "when".
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'Self', item_text: ['a', 'b'], item_condition_item: ['', '2'] })).statusCode, 400, 'self reference');
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'Blank', item_text: ['a', '', 'c'], item_condition_item: ['', '', '2'] })).statusCode, 400, 'points at a blank row');
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'Missing', item_text: ['a', 'b'], item_condition_item: ['9', ''] })).statusCode, 400, 'points past the end');
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'Kind', item_text: ['a'], item_kind: ['video'] })).statusCode, 400);
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'When', item_text: ['a', 'b'], item_condition_item: ['', '1'], item_condition_when: ['', 'maybe'] })).statusCode, 400);
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'Eq', item_text: ['a', 'b'], item_condition_item: ['', '1'], item_condition_when: ['', 'equals'], item_condition_value: ['', ''] })).statusCode, 400, 'equals needs a value');

  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  await a.must('job', { action: 'add-checklist', job_id: job.id, template_id: made.id });
  const rec = () => a.read('job', `&job=${job.id}&tab=checklists`).then(r => r.extra.record);
  let cl = (await rec()).checklists[0];
  assert.deepEqual(cl.items.map(i => [i.position, i.kind, i.visible]), [[1, 'check', true], [2, 'text', false], [3, 'check', false], [4, 'number', false], [5, 'photo', false]], 'the copy carries kind + condition; only #1 shows');
  assert.deepEqual(cl.progress, { done: 0, total: 1, label: '0/1' }, 'hidden items are not counted');
  assert.match(cl.items[1].condition_label, /shown when #1 \(Tear off to the deck\) is done/);
  assert.deepEqual((await a.read('board')).extra.checklist_progress[job.id], { done: 0, total: 1, label: '0/1' });

  await a.must('job', { action: 'toggle-item', item_id: cl.items[0].id, done: '1' });
  cl = (await rec()).checklists[0];
  assert.deepEqual(cl.items.map(i => i.visible), [true, true, false, false, false], '#2 appears once #1 is done');
  assert.equal(cl.progress.label, '1/2');
  // A text answer: stored, counts the item done, and "equals yes" opens #3 (case-insensitive, trimmed).
  const v = await a.must('job', { action: 'set-value', item_id: cl.items[1].id, value: ' Yes ' });
  assert.deepEqual([v.value, v.changed], ['Yes', true]);
  cl = (await rec()).checklists[0];
  assert.deepEqual(cl.items.map(i => i.visible), [true, true, true, false, false]);
  assert.equal(Number(cl.items[1].done), 1, 'an answer counts as done');
  assert.equal(cl.items[1].done_by, a.userId);
  assert.equal(cl.progress.label, '2/3');
  assert.equal((await a.must('job', { action: 'set-value', item_id: cl.items[1].id, value: 'Yes' })).changed, false, 'same value is a no-op');
  await a.must('job', { action: 'set-value', item_id: cl.items[1].id, value: 'no' });
  cl = (await rec()).checklists[0];
  assert.deepEqual(cl.items.map(i => i.visible), [true, true, false, false, false], 'a different answer hides #3 again');
  await a.must('job', { action: 'set-value', item_id: cl.items[1].id, value: 'yes' });
  await a.must('job', { action: 'toggle-item', item_id: cl.items[2].id, done: '1' });
  cl = (await rec()).checklists[0];
  assert.deepEqual(cl.items.map(i => i.visible), [true, true, true, true, true], '#3 done opens #4 and #5');
  assert.equal(cl.progress.label, '3/5');
  // Number answers are validated; a cleared value undoes the item; check / photo items take no value.
  assert.equal((await a.act('job', { action: 'set-value', item_id: cl.items[3].id, value: 'four' })).statusCode, 400);
  assert.equal((await a.must('job', { action: 'set-value', item_id: cl.items[3].id, value: '1,250.5' })).value, '1250.5');
  assert.equal((await a.must('job', { action: 'set-value', item_id: cl.items[3].id, value: '' })).value, null);
  assert.equal(Number((await one('SELECT done FROM field_checklist_items WHERE id=?', [cl.items[3].id])).done), 0);
  assert.equal((await a.act('job', { action: 'set-value', item_id: cl.items[0].id, value: 'x' })).statusCode, 400, 'a check item has no value');
  assert.equal((await a.act('job', { action: 'set-value', item_id: cl.items[4].id, value: 'x' })).statusCode, 400, 'a photo item has no value');
  assert.deepEqual((await a.read('board')).extra.checklist_progress[job.id], { done: 3, total: 5, label: '3/5' });

  // add-item on the job with a kind and a condition; a condition pointing at a missing position is refused.
  const added = await a.must('job', { action: 'add-item', checklist_id: cl.id, text: 'Sheets used (count)', kind: 'number', condition_item: '4', condition_when: 'done' });
  assert.ok(added.id);
  assert.equal((await a.act('job', { action: 'add-item', checklist_id: cl.id, text: 'x', condition_item: '42' })).statusCode, 400);
  cl = (await rec()).checklists[0];
  assert.deepEqual([cl.items[5].kind, cl.items[5].condition, cl.items[5].visible], ['number', { item_position: 4, when: 'done', value: '' }, false]);
  const said = (await logOf(job.id, 'checklist')).map(l => l.said);
  assert.ok(said.some(s => /^Value on Decking > Rotten decking found\?: Yes$/.test(s)), said.join(' | '));
  assert.ok(said.some(s => /^Value on Decking > Count sheets replaced: \(cleared\)$/.test(s)));

  // The Job page: hidden items are not rendered as rows, the photo item shows a disabled Attach photo, text/number carry a value form.
  const html = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=checklists`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /name="action" value="set-value"/);
  assert.match(html.body, /<button class="btn-ghost" type="button" disabled title="Photos are attached/);
  assert.match(html.body, /1 hidden until other steps are done/);
  assert.doesNotMatch(html.body, /Sheets used \(count\)<\/span>/, 'a hidden item has no checkbox row');
  assert.match(html.body, /Waiting: #6 Sheets used \(count\)/);
  assert.match(html.body, /format=csv&(amp;)?table=0/, 'CSV link on the tab');
  assert.match(html.body, /name="condition_item"/);
  const tplPage = await a.b.get(`/field/checklists?project=${a.projectId}&template=${made.id}`);
  assert.match(tplPage.body, /name="item_kind"/);
  assert.match(tplPage.body, /name="item_condition_item" value="2"/);
  assert.match(tplPage.body, /<option value="equals" selected>/);
});

test('CSV export: one job (via /field/job) and the whole project (via /field/checklists), Job ID only, hidden items flagged', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Zelda Zinnia', customer_phone: '555-0100', address: '12 Fake Lane', company: 'Zinnia Holdings' });
  const job2 = await a.must('board', { action: 'create', customer_name: 'Eli Elm' });
  await a.must('job', { action: 'add-checklist', job_id: job.id, name: 'Punch list', items: [{ text: 'Flashing, "north" side' }, { text: 'Ridge cap', kind: 'number', condition: { item: 1, when: 'done' } }] });
  await a.must('job', { action: 'add-checklist', job_id: job2.id, name: 'Other', items: 'Clean up' });
  const item = await one('SELECT id FROM field_checklist_items ORDER BY id LIMIT 1');
  await a.must('job', { action: 'toggle-item', item_id: item.id, done: '1' });
  await a.must('job', { action: 'note-item', item_id: item.id, note: 'Sealed' });

  const csv = await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.headers['content-disposition'], /field-job-0\.csv/);
  const lines = csv.body.trim().split('\r\n');
  assert.equal(lines[0], 'Job ID,Checklist,#,Item,Kind,Done,Done by,Done at (ET),Value,Note,Photo needed,Shown');
  assert.equal(lines.length, 3, 'only this job');
  assert.match(lines[1], new RegExp(`^${job.job_code},Punch list,1,"Flashing, ""north"" side",check,yes,,\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2},,Sealed,,yes$`));
  assert.equal(lines[2], `${job.job_code},Punch list,2,Ridge cap,number,no,,,,,,yes`);
  const scrubbed = csv.body.split(job.job_code).join('JOB');
  for (const pii of ['Zelda', 'Zinnia', '555-0100', 'Fake Lane', 'Holdings', 'owner-a@example.com']) assert.doesNotMatch(scrubbed, new RegExp(pii), `CSV must not carry ${pii}`);

  await a.must('job', { action: 'toggle-item', item_id: item.id, done: '0', expected_done: '1' });
  const all = await a.b.get(`/field/checklists?project=${a.projectId}&format=csv&table=0`);
  assert.equal(all.statusCode, 200);
  assert.match(all.headers['content-disposition'], /field-checklists-0\.csv/);
  const rows = all.body.trim().split('\r\n');
  assert.equal(rows.length, 4, 'header + 3 items across both jobs');
  assert.ok(rows.some(r => r.startsWith(`${job2.job_code},Other,1,Clean up,check,no`)));
  assert.ok(rows.some(r => r === `${job.job_code},Punch list,2,Ridge cap,number,no,,,,,,hidden`), `hidden flagged: ${rows.join(' | ')}`);
  assert.doesNotMatch(all.body.split(job.job_code).join('JOB'), /Zinnia|Zelda|555-0100/);
  const { toolList, runTool } = await import('../src/api/tools.js');
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [a.workspaceId]); const user = await one('SELECT * FROM users WHERE id=?', [a.userId]);
  const api = await runTool({ auth: { user, workspace: ws }, toolkit: 'field', slug: 'checklists', args: { project: a.projectId }, format: 'csv', table: 0 });
  assert.equal(api.status, 200);
  assert.equal(api.csv.split('\r\n')[0], 'Job ID,Checklist,#,Item,Kind,Done,Done by,Done at (ET),Value,Note,Photo needed,Shown');
  assert.ok(toolList().find(x => x.key === 'field/time-report')?.handler, 'the new tool is in ia.js and registered');
});

test('shared templates: visible and usable from another project of the workspace, never from another workspace; only the owner edits; filter + toggle', async () => {
  const a = await tenant('owner-a@example.com');
  const a2 = await tenant('owner-a@example.com', { workspaceId: a.workspaceId, userId: a.userId, projectName: 'Brand 2' });
  const b = await tenant('owner-b@example.com');
  const shared = await a.must('checklists', { action: 'create-template', name: 'Shared walk', items: 'Walk the roof\nPhotograph the ridge', shared: '1' });
  const mine = await a.must('checklists', { action: 'create-template', name: 'Private list', items: 'Only here' });
  assert.deepEqual([shared.shared, shared.source, mine.shared], [1, 'manual', 0]);

  let seen = (await a2.read('checklists')).extra.templates;
  assert.deepEqual(seen.map(t => [t.name, t.shared, t.owned]), [['Shared walk', 1, 0]], 'project 2 sees the shared one as not its own');
  assert.equal((await b.read('checklists')).extra.templates.length, 0, 'another workspace sees nothing');
  assert.equal((await b.read('checklists', '&scope=shared')).extra.templates.length, 0);
  const viewed = (await a2.read('checklists', `&template=${shared.id}`)).extra.editing;
  assert.equal(viewed.owned, 0);
  assert.equal((await a2.b.get(`/field/checklists?format=json&project=${a2.projectId}&template=${mine.id}`)).statusCode, 404, 'the private one is invisible');
  assert.equal((await b.b.get(`/field/checklists?format=json&project=${b.projectId}&template=${shared.id}`)).statusCode, 404);

  // Project 2 may add it to a job; it may not edit, archive or re-share it.
  const job2 = await a2.must('board', { action: 'create', customer_name: 'Other Brand' });
  const added = await a2.must('job', { action: 'add-checklist', job_id: job2.id, template_id: shared.id });
  assert.equal(added.items, 2);
  assert.equal((await a2.act('job', { action: 'add-checklist', job_id: job2.id, template_id: mine.id })).statusCode, 404);
  assert.equal((await a2.act('checklists', { action: 'update-template', template_id: shared.id, name: 'Taken', items: 'x' })).statusCode, 404);
  assert.equal((await a2.act('checklists', { action: 'archive-template', template_id: shared.id })).statusCode, 404);
  assert.equal((await a2.act('checklists', { action: 'share-template', template_id: shared.id, shared: '0' })).statusCode, 404);
  const jobB = await b.must('board', { action: 'create', customer_name: 'Private B' });
  assert.equal((await b.act('job', { action: 'add-checklist', job_id: jobB.id, template_id: shared.id })).statusCode, 404, 'another workspace cannot use it');
  assert.equal((await a.read('checklists')).extra.templates.find(t => t.id === shared.id).used, 1, 'usage from the other project counts');

  // Filters on the owner's page, then the toggle.
  assert.deepEqual((await a.read('checklists', '&scope=shared')).extra.templates.map(t => t.name), ['Shared walk']);
  assert.deepEqual((await a.read('checklists', '&scope=mine')).extra.templates.map(t => t.name), ['Private list', 'Shared walk']);
  assert.equal((await a.b.get(`/field/checklists?format=json&project=${a.projectId}&scope=everyone`)).statusCode, 400);
  await a.must('checklists', { action: 'share-template', template_id: mine.id, shared: '1' });
  assert.deepEqual((await a2.read('checklists')).extra.templates.map(t => t.name), ['Private list', 'Shared walk']);
  await a.must('checklists', { action: 'share-template', template_id: shared.id, shared: '0' });
  assert.deepEqual((await a2.read('checklists')).extra.templates.map(t => t.name), ['Private list']);
  assert.equal((await a2.read('job', `&job=${job2.id}`)).extra.record.checklists.length, 1, 'the copy already on the job stays');
  const said = (await logOf(null, 'checklist')).map(l => l.said);
  assert.ok(said.some(s => /^Template "Shared walk" created \(2 items, shared\)$/.test(s)), said.join(' | '));
  assert.ok(said.some(s => /^Template "Private list" shared with every project in the workspace$/.test(s)));
  assert.ok(said.some(s => /^Template "Shared walk" no longer shared$/.test(s)));
  const html = await a.b.get(`/field/checklists?project=${a.projectId}`);
  assert.match(html.body, /name="action" value="share-template"/);
  assert.match(html.body, /scope=shared/);
  assert.match(html.body, /Export checklists CSV/);
  const html2 = await a2.b.get(`/field/checklists?project=${a2.projectId}`);
  assert.match(html2.body, /from another project/);
  assert.doesNotMatch(html2.body, /name="action" value="archive-template"/, 'no Archive on a template that is not ours');
});

test('AI draft: not configured = honest state and a refused post; with a stubbed client it returns 6-12 items, saves nothing, logs the run; saving goes through Create as source=ai', async () => {
  const a = await tenant('owner-a@example.com');
  let page = await a.read('checklists');
  assert.deepEqual([page.extra.ai.configured, page.extra.ai.needs.envVar, page.extra.draft], [false, 'ANTHROPIC_API_KEY', null]);
  const refused = await a.act('checklists', { action: 'draft-ai', description: 'Replace a 20-square shingle roof with ridge vent' });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /AI is not configured/);
  let html = await a.b.get(`/field/checklists?project=${a.projectId}`);
  assert.match(html.body, /AI not configured/);
  assert.match(html.body, /<button class="btn" type="submit" disabled>Draft with AI<\/button>/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_checklist_templates')).n), 0);

  // Stubbed client: the shared Claude client is never reached.
  const calls = [];
  extras.deps.configured = () => true;
  extras.deps.complete = async (args) => {
    calls.push(args);
    return { text: 'Here you go:\n```json\n{"name":"Shingle reroof","items":[{"text":"Photograph the roof from the ground","kind":"photo","photo_stage":"before"},{"text":"Tear off to the deck","kind":"check"},{"text":"Count rotten sheets","kind":"number"},{"text":"Install ice and water shield"},{"text":"Install ridge vent","kind":"check"},{"text":"Photograph the finished roof","kind":"photo","photo_stage":"after"},{"text":"Note anything left to fix","kind":"text"},{"text":"","kind":"check"}]}\n```', model: 'claude-test', usage: { input: 10, output: 20 } };
  };
  const r = await a.act('checklists', { action: 'draft-ai', description: 'Replace a 20-square shingle roof with ridge vent' });
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.redirect, undefined, 'the draft stays on the page, no redirect');
  assert.deepEqual([body.result.draft, body.result.saved, body.result.name, body.result.model], [true, false, 'Shingle reroof', 'claude-test']);
  assert.deepEqual(body.result.items.map(i => [i.text, i.kind, i.required_photo_stage]), [
    ['Photograph the roof from the ground', 'photo', 'before'], ['Tear off to the deck', 'check', null], ['Count rotten sheets', 'number', null], ['Install ice and water shield', 'check', null],
    ['Install ridge vent', 'check', null], ['Photograph the finished roof', 'photo', 'after'], ['Note anything left to fix', 'text', null],
  ], 'blank item dropped, kinds kept, unknown fields ignored');
  assert.equal(body.extra.draft.name, 'Shingle reroof');
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /JSON only/);
  assert.match(calls[0].user, /20-square shingle roof/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_checklist_templates')).n), 0, 'a draft saves nothing');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_checklist_template_items')).n), 0);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='field.checklist_template.ai_drafted'"), 'the run is on the activity log');
  assert.equal((await a.act('checklists', { action: 'draft-ai', description: 'roof' })).statusCode, 400, 'too short');
  extras.deps.complete = async () => ({ text: '{"items":[{"text":"one"},{"text":"two"}]}', model: 'claude-test' });
  const few = await a.act('checklists', { action: 'draft-ai', description: 'Replace two pipe boots on a ranch house' });
  assert.equal(few.statusCode, 502);
  assert.match(few.json().error, /2 usable items; it needs at least 6/);
  extras.deps.complete = async () => { throw new Error('Claude API 529: overloaded'); };
  const down = await a.act('checklists', { action: 'draft-ai', description: 'Replace two pipe boots on a ranch house' });
  assert.equal(down.statusCode, 502);
  assert.match(down.json().error, /AI draft failed: Claude API 529/);
  extras.deps.complete = async () => ({ text: JSON.stringify({ name: 'Long', items: Array.from({ length: 20 }, (_, i) => ({ text: `Step ${i + 1}` })) }) });
  const many = (await a.act('checklists', { action: 'draft-ai', description: 'Full tear-off and reroof of a two-story house' })).json().result;
  assert.equal(many.items.length, 12, 'capped at 12');

  // The user edits the draft in the New template form and saves it: an ordinary create with source=ai.
  const saved = await a.must('checklists', { action: 'create-template', name: 'Shingle reroof', source: 'ai', item_text: body.result.items.map(i => i.text), item_kind: body.result.items.map(i => i.kind), item_stage: body.result.items.map(i => i.required_photo_stage || '') });
  assert.deepEqual([saved.items, saved.source], [7, 'ai']);
  page = await a.read('checklists');
  assert.equal(page.extra.templates[0].source, 'ai');
  assert.equal(page.extra.templates[0].items[0].kind, 'photo');
  assert.equal((await a.act('checklists', { action: 'create-template', name: 'X', items: 'y', source: 'oracle' })).statusCode, 400);
  html = await a.b.get(`/field/checklists?project=${a.projectId}`);
  assert.match(html.body, /<button class="btn" type="submit" >Draft with AI<\/button>/);
  assert.match(html.body, /name="action" value="draft-ai"/);
});

test('time report: hours and labor cost by worker, by job and by week over a range; running timers out; filters; CSV x3; bad ranges are 400', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '20' });
  const lee = await a.must('timesheets', { action: 'add-worker', name: 'Lee Larch' });
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const job2 = await a.must('board', { action: 'create', customer_name: 'Eli Elm' });
  const add = (worker_id, job_id, date, start, end, extra = {}) => a.must('job', { action: 'add-time', job_id, worker_id, date, start, end, ...extra });
  await add(pat.id, job.id, '2026-06-01', '08:00', '12:00');            // week 1 Mon 4h  $80
  await add(pat.id, job2.id, '2026-06-02', '23:30', '23:59');           // week 1 Tue 29m (ET keeps it on Tue) $9.67
  await add(lee.id, job.id, '2026-06-03', '07:00', '11:00', { break_minutes: '60' }); // week 1 Wed 3h no rate
  await add(pat.id, job.id, '2026-06-09', '08:00', '09:00');            // week 2 Tue 1h $20
  await add(lee.id, job2.id, '2026-06-14', '09:00', '10:00');           // week 2 Sun 1h no rate
  await add(pat.id, job.id, '2026-06-15', '08:00', '09:00');            // week 3: outside the range below
  await a.must('job', { action: 'start-timer', job_id: job2.id, worker_id: lee.id }); // running: never labor

  const vm = await a.read('time-report', '&from=2026-06-01&to=2026-06-14');
  assert.deepEqual(vm.extra.range, { from: '2026-06-01', to: '2026-06-14', days: 14 });
  assert.deepEqual(vm.extra.by_worker.map(w => [w.worker_name, w.minutes, w.hours, w.cost_cents, w.unrated_minutes, w.entries, w.jobs]), [
    ['Lee Larch', 240, 4, null, 240, 2, [job.job_code, job2.job_code].sort()],
    ['Pat Pine', 329, 5.48, Math.round(329 * 2000 / 60), 0, 3, [job.job_code, job2.job_code].sort()],
  ]);
  assert.deepEqual(vm.extra.by_job.map(j => [j.job_code, j.minutes, j.cost_cents, j.unrated_minutes, j.workers]), [
    [job.job_code, 480, Math.round(300 * 2000 / 60), 180, ['Lee Larch', 'Pat Pine']],
    [job2.job_code, 89, Math.round(29 * 2000 / 60), 60, ['Lee Larch', 'Pat Pine']],
  ]);
  assert.deepEqual(vm.extra.by_week.map(w => [w.week_start, w.week_end, w.minutes, w.cost_cents, w.workers, w.jobs, w.entries]), [
    ['2026-06-01', '2026-06-07', 449, Math.round(269 * 2000 / 60), 2, 2, 3],
    ['2026-06-08', '2026-06-14', 120, 2000, 2, 2, 2],
  ]);
  const t = vm.extra.totals;
  assert.deepEqual([t.minutes, t.hours_label, t.cost_cents, t.unrated_minutes, t.entries, t.workers, t.jobs, t.weeks], [569, '9.48h', Math.round(329 * 2000 / 60), 240, 5, 2, 2, 2]);
  assert.deepEqual(vm.kpis.map(k => [k.label, k.value]), [['Hours', '9.48h'], ['Labor cost', '$109.67'], ['Workers', 2], ['Jobs', 2], ['Weeks', 2]]);
  assert.equal(vm.kpis[1].sub, '4h without a rate');
  assert.equal(vm.kpis[0].sub, '2026-06-01 to 2026-06-14');

  const byWorker = await a.read('time-report', `&from=2026-06-01&to=2026-06-14&worker=${lee.id}`);
  assert.deepEqual(byWorker.extra.by_worker.map(w => w.worker_name), ['Lee Larch']);
  assert.equal(byWorker.extra.totals.minutes, 240);
  const byJob = await a.read('time-report', `&from=2026-06-01&to=2026-06-14&job=${job2.id}`);
  assert.deepEqual(byJob.extra.by_job.map(j => [j.job_code, j.minutes]), [[job2.job_code, 89]]);
  assert.equal(byJob.extra.by_week.length, 2);
  const oneDay = await a.read('time-report', '&from=2026-06-02&to=2026-06-02');
  assert.deepEqual([oneDay.extra.totals.minutes, oneDay.extra.range.days], [29, 1], 'the 23:30 ET entry is Tuesday, not Wednesday');
  const dflt = await a.read('time-report');
  const thisWeek = field.weekOf();
  assert.equal(dflt.extra.range.to, thisWeek.end);
  assert.equal(dflt.extra.range.days, 28, 'default: this week and the three before');
  assert.equal(dflt.extra.totals.entries, 0, 'nothing from June lands in the default range and the running timer is not labor');
  assert.equal((await a.b.get(`/field/time-report?format=json&project=${a.projectId}&from=2026-06-10&to=2026-06-01`)).statusCode, 400, 'to before from');
  assert.equal((await a.b.get(`/field/time-report?format=json&project=${a.projectId}&from=2024-01-01&to=2026-06-01`)).statusCode, 400, 'over a year');
  assert.equal((await a.b.get(`/field/time-report?format=json&project=${a.projectId}&from=soon`)).statusCode, 400);

  const csv = async (table) => { const r = await a.b.get(`/field/time-report?project=${a.projectId}&from=2026-06-01&to=2026-06-14&format=csv&table=${table}`); assert.equal(r.statusCode, 200); assert.match(r.headers['content-disposition'], new RegExp(`field-time-report-${table}\\.csv`)); return r.body.trim().split('\r\n'); };
  const w = await csv(0);
  assert.equal(w[0], 'Worker,Hours,Minutes,Rate ($/h),Labor cost ($),Minutes without a rate,Entries,Jobs');
  assert.equal(w[1], `Lee Larch,4,240,,,240,2,${[job.job_code, job2.job_code].sort().join(' ')}`);
  assert.equal(w[2], `Pat Pine,5.48,329,20.00,109.67,0,3,${[job.job_code, job2.job_code].sort().join(' ')}`);
  const j = await csv(1);
  assert.equal(j[0], 'Job ID,Status,Hours,Minutes,Labor cost ($),Minutes without a rate,Entries,Workers');
  assert.equal(j[1], `${job.job_code},Needs Bid,8,480,100.00,180,3,Lee Larch; Pat Pine`);
  const k = await csv(2);
  assert.equal(k[0], 'Week of,To,Hours,Minutes,Labor cost ($),Minutes without a rate,Entries,Workers,Jobs');
  assert.equal(k[2], '2026-06-08,2026-06-14,2,120,20.00,60,2,2,2');
  for (const lines of [w, j, k]) assert.doesNotMatch(lines.join('\n').split(job.job_code).join('JOB').split(job2.job_code).join('JOB'), /Ross|Elm|owner-a/);

  const html = await a.b.get(`/field/time-report?project=${a.projectId}&from=2026-06-01&to=2026-06-14`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Time report 2026-06-01 to 2026-06-14/);
  assert.match(html.body, /<strong>Pat Pine<\/strong>/);
  assert.match(html.body, /format=csv&(amp;)?table=2/);
  assert.match(html.body, /href="\/field\/timesheets\?project=\d+&(amp;)?week=2026-06-08"/, 'Open week link');
  const sheet = await a.b.get(`/field/timesheets?project=${a.projectId}`);
  assert.match(sheet.body, /href="\/field\/time-report\?project=\d+"/, 'the Timesheets page links to the report');
  const { runTool } = await import('../src/api/tools.js');
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [a.workspaceId]); const user = await one('SELECT * FROM users WHERE id=?', [a.userId]);
  const api = await runTool({ auth: { user, workspace: ws }, toolkit: 'field', slug: 'time-report', args: { project: a.projectId, from: '2026-06-01', to: '2026-06-14' } });
  assert.equal(api.status, 200);
  assert.equal(api.body.extra.totals.minutes, 569);
  assert.equal(api.body.spend.run, false);
});

test('reminders: CRUD on the timesheets page, logged; due once per scheduled day; each kind writes the right notice and never sends anything', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '20' });
  const lee = await a.must('timesheets', { action: 'add-worker', name: 'Lee Larch' });
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const r1 = await a.must('timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '17:30', days: ['mon', 'tue', 'wed', 'thu', 'fri'] });
  assert.deepEqual([r1.kind, r1.at_time, r1.days, r1.worker_id, r1.enabled], ['clock_out', '17:30', 'mon,tue,wed,thu,fri', null, 1]);
  const r2 = await a.must('timesheets', { action: 'add-reminder', kind: 'forgot_clock_in', at_time: '9:15', days: 'mon,wed', worker_id: lee.id });
  assert.deepEqual([r2.at_time, r2.days, r2.worker_id], ['09:15', 'mon,wed', lee.id]);
  const r3 = await a.must('timesheets', { action: 'add-reminder', kind: 'weekly_submit', at_time: '16:00', days: 'fri' });
  assert.equal((await a.act('timesheets', { action: 'add-reminder', kind: 'nap', at_time: '12:00' })).statusCode, 400);
  assert.equal((await a.act('timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '5pm' })).statusCode, 400);
  assert.equal((await a.act('timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '17:00', days: 'someday' })).statusCode, 400);
  assert.equal((await a.act('timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '17:00', worker_id: 9999 })).statusCode, 404);
  let page = await a.read('timesheets');
  assert.deepEqual(page.extra.reminders.map(r => [r.label, r.at_time, r.days_list, r.worker_name, r.enabled]), [
    ['Forgot to clock in', '09:15', ['mon', 'wed'], 'Lee Larch', 1], ['Submit the week', '16:00', ['fri'], null, 1], ['Clock out', '17:30', ['mon', 'tue', 'wed', 'thu', 'fri'], null, 1],
  ]);
  assert.ok(await one("SELECT id FROM jobs WHERE type='field_time_reminders' AND state='queued'"), 'the first reminder starts the worker series');
  await a.must('timesheets', { action: 'update-reminder', reminder_id: r3.id, enabled: '0' });
  assert.equal((await a.read('timesheets')).extra.reminders.find(r => r.id === r3.id).enabled, 0);
  await a.must('timesheets', { action: 'update-reminder', reminder_id: r3.id, enabled: '1', at_time: '15:00', days: 'thu,fri' });
  const said = (await logOf(null, 'time')).map(l => l.said);
  assert.ok(said.some(s => /^Reminder added: Clock out at 17:30 ET on mon, tue, wed, thu, fri \(in-app notice only; nothing is emailed or texted\)$/.test(s)), said.join(' | '));
  assert.ok(said.some(s => /^Reminder added: Forgot to clock in at 09:15 ET on mon, wed for Lee Larch/.test(s)));
  assert.ok(said.some(s => /^Reminder paused: Submit the week at 16:00 ET on fri$/.test(s)));
  assert.ok(said.some(s => /^Reminder saved: Submit the week at 15:00 ET on thu, fri$/.test(s)));

  // Due logic (Eastern): Monday 2026-06-01 17:45 ET = 21:45Z. Not before 17:30, not on Saturday, not twice the same day.
  const monday1745 = new Date('2026-06-01T21:45:00Z');
  const rows = async () => Object.fromEntries((await q('SELECT * FROM field_time_reminders')).map(r => [r.id, r]));
  let R = await rows();
  assert.equal(tr.isDue(R[r1.id], monday1745), true);
  assert.equal(tr.isDue(R[r1.id], new Date('2026-06-01T21:00:00Z')), false, '17:00 ET is before 17:30');
  assert.equal(tr.isDue(R[r1.id], new Date('2026-06-06T22:00:00Z')), false, 'Saturday is not a listed day');
  assert.equal(tr.isDue(R[r2.id], monday1745), true, 'Monday 17:45 is past 09:15');
  assert.equal(tr.isDue(R[r2.id], new Date('2026-06-02T15:00:00Z')), false, 'Tuesday is not mon/wed');
  assert.equal(tr.isDue(R[r3.id], monday1745), false, 'thu/fri only');
  assert.equal(tr.isDue({ ...R[r1.id], enabled: 0 }, monday1745), false);

  // Fire on Monday 17:45 ET: Pat is on the clock (clock_out), Lee has no time today (forgot_clock_in for Lee).
  const timer = await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: pat.id });
  await q('UPDATE field_time_entries SET started_at=? WHERE id=?', [field.fromBusinessTime('2026-06-01', '08:00'), timer.id]);
  let out = await tr.runTimeReminders({ now: monday1745 });
  assert.deepEqual(out, { checked: 3, fired: 2, notices: 2, errors: 0 });
  let notices = (await a.read('timesheets')).extra.notices;
  assert.equal(notices.length, 2);
  const clockOut = notices.find(n => n.kind === 'clock_out'); const forgot = notices.find(n => n.kind === 'forgot_clock_in');
  assert.match(clockOut.text, new RegExp(`^Pat Pine is still on the clock on ${job.job_code} \\(started 2026-06-01 08:00 ET\\)`));
  assert.equal(clockOut.href, `/field/job?project=${a.projectId}&job=${job.id}&tab=time`);
  assert.equal(clockOut.job_code, job.job_code);
  assert.match(forgot.text, /^Lee Larch has no time logged today \(2026-06-01\)/);
  assert.equal(forgot.worker_name, 'Lee Larch');
  assert.equal((await a.read('timesheets')).extra.unread_notices, 2);
  const jobLog = (await logOf(job.id, 'time')).map(l => l.said);
  assert.ok(jobLog.some(s => /^Reminder: Pat Pine is still on the clock/.test(s)), 'the clock-out notice is on the Job Log too');
  // Same day again: nothing. Later the same evening: nothing. Next scheduled day: fires again.
  out = await tr.runTimeReminders({ now: new Date('2026-06-01T22:30:00Z') });
  assert.deepEqual([out.fired, out.notices], [0, 0], 'once per day');
  out = await tr.runTimeReminders({ now: new Date('2026-06-02T22:00:00Z') });
  assert.deepEqual([out.fired, out.notices], [1, 1], 'Tuesday: clock_out fires (Pat still running); forgot_clock_in is mon/wed only');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_notices')).n), 3);
  await a.must('job', { action: 'stop-timer', entry_id: timer.id });
  out = await tr.runTimeReminders({ now: new Date('2026-06-03T22:00:00Z') });
  assert.deepEqual([out.fired, out.notices], [2, 1], 'Wednesday: clock_out fires with no one running (0 notices), forgot_clock_in writes one for Lee');
  R = await rows();
  assert.equal(field.businessDay(new Date(R[r1.id].last_fired_at)).date, '2026-06-03');
  // Friday 15:00 ET: the weekly summary for the week of 2026-06-01.
  await a.must('job', { action: 'add-time', job_id: job.id, worker_id: lee.id, date: '2026-06-04', minutes: '90' });
  out = await tr.runTimeReminders({ now: new Date('2026-06-05T19:30:00Z') });
  const weekly = (await a.read('timesheets')).extra.notices.find(n => n.kind === 'weekly_submit');
  assert.ok(weekly, 'weekly notice written');
  assert.match(weekly.text, /^Week of 2026-06-01: [\d.]+h tracked by 2 workers\. Review the timesheet and export it\.$/);
  assert.equal(weekly.href, `/field/timesheets?project=${a.projectId}&week=2026-06-01`);

  // Nothing is ever sent: no mail/sms module is touched and the notice row is the whole effect.
  const src = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/field/time-report.js', import.meta.url), 'utf8'));
  assert.doesNotMatch(src, /nodemailer|sendmail|smtp|twilio|sms\(|sendEmail|fetch\(/i, 'the reminder module has no sender');

  // Mark read; remove; the series job ends when no enabled reminder is left.
  const marked = await a.must('timesheets', { action: 'mark-notices' });
  assert.ok(marked.marked >= 4);
  assert.equal((await a.read('timesheets')).extra.unread_notices, 0);
  for (const id of [r1.id, r2.id, r3.id]) await a.must('timesheets', { action: 'remove-reminder', reminder_id: id });
  assert.equal((await a.act('timesheets', { action: 'remove-reminder', reminder_id: r1.id })).statusCode, 404);
  assert.equal((await a.read('timesheets')).extra.reminders.length, 0);
  assert.ok(Number((await one('SELECT COUNT(*) AS n FROM field_notices')).n) >= 5, 'notices outlive their reminder');
  const html = await a.b.get(`/field/timesheets?project=${a.projectId}`);
  assert.match(html.body, /name="action" value="add-reminder"/);
  assert.match(html.body, /id="reminders"/);
  assert.match(html.body, /never sends an email or a text/);
  assert.match(html.body, /Pat Pine is still on the clock/);
});

test('reminder job on the jobs worker: one dedupe-keyed row, fires due reminders through tick(), re-queues itself, ends when none are enabled', async () => {
  const a = await tenant('owner-a@example.com');
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine' });
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: pat.id });
  // 00:00 on every day: due at any wall-clock time, so the test is independent of when it runs.
  const r = await a.must('timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '00:00', days: 'mon,tue,wed,thu,fri,sat,sun' });
  const jobs = () => q("SELECT id, state, run_after, payload, result FROM jobs WHERE type='field_time_reminders' ORDER BY id");
  let rows = await jobs();
  assert.equal(rows.length, 1, 'ensureReminderJob queued exactly one row');
  await tr.ensureReminderJob(); await tr.ensureReminderJob();
  assert.equal((await jobs()).length, 1, 'dedupe: a second ensure adds nothing');
  const first = rows[0].id;
  let s = await tick({ budgetMs: 20000 });
  assert.equal(s.ran, 1);
  assert.equal(s.requeued, 1, 'the series re-queues itself');
  rows = await jobs();
  assert.equal(rows[0].id, first);
  assert.equal(rows[0].state, 'queued');
  assert.ok(new Date(rows[0].run_after) > new Date(), `next run is in the future: ${rows[0].run_after}`);
  const payload = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
  assert.deepEqual(payload.last, { checked: 1, fired: 1, notices: 1, errors: 0 });
  const notices = await q('SELECT * FROM field_notices');
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /Pat Pine is still on the clock/);
  // Not due yet (run_after in the future): tick does nothing; pulling it forward fires again only if the day changed (it did not).
  s = await tick({ budgetMs: 20000 });
  assert.equal(s.ran, 0);
  await q("UPDATE jobs SET run_after = NOW() - INTERVAL 1 MINUTE WHERE type='field_time_reminders'");
  s = await tick({ budgetMs: 20000 });
  assert.deepEqual([s.ran, s.requeued], [1, 1]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_notices')).n), 1, 'same day: no second notice');
  // Pause the only reminder: the next run ends the series.
  await a.must('timesheets', { action: 'update-reminder', reminder_id: r.id, enabled: '0' });
  await q("UPDATE jobs SET run_after = NOW() - INTERVAL 1 MINUTE WHERE type='field_time_reminders'");
  s = await tick({ budgetMs: 20000 });
  assert.deepEqual([s.ran, s.done], [1, 1]);
  rows = await jobs();
  assert.equal(rows[0].state, 'done');
  const result = typeof rows[0].result === 'string' ? JSON.parse(rows[0].result) : rows[0].result;
  assert.equal(result.ended, 'no enabled reminders');
  // Resuming starts a fresh row.
  await a.must('timesheets', { action: 'update-reminder', reminder_id: r.id, enabled: '1' });
  rows = await jobs();
  assert.deepEqual(rows.map(x => x.state), ['done', 'queued']);
  assert.ok(tr.nextRun(new Date('2026-06-01T12:07:00Z')).toISOString() === '2026-06-01T12:15:00.000Z');
});

test('project scoping: reminders, notices and the time report never cross a project or workspace; a shared template is the only thing that crosses projects', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const a2 = await tenant('owner-a@example.com', { workspaceId: a.workspaceId, userId: a.userId, projectName: 'Brand 2' });
  const pat = await a.must('timesheets', { action: 'add-worker', name: 'Pat Pine', rate: '20' });
  const job = await a.must('board', { action: 'create', customer_name: 'Private A' });
  await a.must('job', { action: 'add-time', job_id: job.id, worker_id: pat.id, date: '2026-06-02', minutes: '60' });
  await a.must('job', { action: 'start-timer', job_id: job.id, worker_id: pat.id });
  const rem = await a.must('timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '00:00', days: 'mon,tue,wed,thu,fri,sat,sun' });
  await tr.runTimeReminders();
  assert.equal((await a.read('timesheets')).extra.notices.length, 1);
  for (const other of [b, a2]) {
    const vm = await other.read('timesheets');
    assert.equal(vm.extra.reminders.length, 0);
    assert.equal(vm.extra.notices.length, 0);
    assert.equal(vm.extra.unread_notices, 0);
    assert.equal((await other.act('timesheets', { action: 'update-reminder', reminder_id: rem.id, enabled: '0' })).statusCode, 404);
    assert.equal((await other.act('timesheets', { action: 'remove-reminder', reminder_id: rem.id })).statusCode, 404);
    assert.equal((await other.act('timesheets', { action: 'add-reminder', kind: 'clock_out', at_time: '17:00', worker_id: pat.id })).statusCode, 404, 'a foreign worker cannot be named');
    const rep = await other.read('time-report', '&from=2026-06-01&to=2026-06-07');
    assert.deepEqual([rep.extra.totals.minutes, rep.extra.by_worker.length, rep.extra.by_job.length], [0, 0, 0]);
    assert.equal((await other.read('time-report', `&from=2026-06-01&to=2026-06-07&worker=${pat.id}`)).extra.totals.minutes, 0, 'filtering by a foreign worker shows nothing');
    const notice = await one('SELECT id FROM field_notices ORDER BY id LIMIT 1');
    assert.equal((await other.must('timesheets', { action: 'mark-notices', notice_id: notice.id })).marked, 0, 'cannot mark another project\'s notice');
  }
  assert.equal((await one('SELECT enabled FROM field_time_reminders WHERE id=?', [rem.id])).enabled, 1);
  assert.equal((await one('SELECT read_at FROM field_notices ORDER BY id LIMIT 1')).read_at, null);
  // Checklist values and the per-job CSV are fenced too.
  await a.must('job', { action: 'add-checklist', job_id: job.id, name: 'Punch', items: [{ text: 'Count', kind: 'number' }] });
  const item = await one('SELECT id FROM field_checklist_items ORDER BY id LIMIT 1');
  assert.equal((await b.act('job', { action: 'set-value', item_id: item.id, value: '3' })).statusCode, 404);
  assert.equal((await a2.act('job', { action: 'set-value', item_id: item.id, value: '3' })).statusCode, 404);
  assert.equal((await b.b.get(`/field/job?project=${b.projectId}&job=${job.id}&format=csv&table=0`)).statusCode, 404);
  assert.equal((await b.b.get(`/field/checklists?project=${b.projectId}&format=csv&table=0`)).body.trim().split('\r\n').length, 1, 'header only');
  assert.equal((await one('SELECT value FROM field_checklist_items WHERE id=?', [item.id])).value, null);
});
