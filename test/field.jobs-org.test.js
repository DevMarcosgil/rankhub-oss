// test/field.jobs-org.test.js — Projects organization for jobs (migration 095): labels, groups (manual + smart), job
// templates, merge, trash / restore / permanent delete, starring, jobs without an address, custom fields, the Job Map
// (honest state with geocoding off), the Timeline tab, project scoping and the read-only API. Same harness as
// test/field.checklists.test.js. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

delete process.env.GEOCODE_ENABLED;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool, getPool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const org = await import('../src/field/jobs-org.js');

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
  const html = async (path) => { const r = await b.get(`/field/${path}${path.includes('?') ? '&' : '?'}project=${projectId}`); assert.equal(r.statusCode, 200, r.body.slice(0, 500)); return r.body; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, b, read, act, must, html };
}
const logOf = (jobId, kind) => q('SELECT kind, said FROM field_log WHERE job_id=? AND kind=? ORDER BY id', [jobId, kind]);
const count = async (table, where = '1=1', args = []) => Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, args)).n);

test('migration 095 creates the seven org tables and the field_jobs columns (starred, deleted_at, merged_into_id, geocoded_at; lat/lng kept)', async () => {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name LIKE 'field_job_%'")).map(r => r.t || r.TABLE_NAME).sort();
  for (const t of ['field_job_labels', 'field_job_label_links', 'field_job_groups', 'field_job_group_links', 'field_job_templates', 'field_job_custom_fields', 'field_job_custom_values']) assert.ok(tables.includes(t), t);
  const cols = Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_jobs'")).map(r => [r.c, r]));
  assert.equal(cols.starred.n, 'NO'); assert.equal(String(cols.starred.d), '0');
  assert.equal(cols.deleted_at.n, 'YES'); assert.equal(cols.merged_into_id.n, 'YES'); assert.equal(cols.geocoded_at.n, 'YES');
  assert.match(cols.lat.ty, /decimal/i); assert.match(cols.lng.ty, /decimal/i);
  const kinds = Object.fromEntries((await q("SELECT column_name AS c, column_type AS ty FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name IN ('field_job_groups', 'field_job_custom_fields') AND column_name='kind'")).map(r => [r.ty.toLowerCase(), 1]));
  assert.ok(kinds["enum('manual','smart')"], 'group kind enum'); assert.ok(kinds["enum('text','number','date','select','checkbox')"], 'field kind enum');
  const links = Object.fromEntries((await q("SELECT column_name AS c, column_key AS k FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_job_label_links'")).map(r => [r.c, r.k]));
  assert.equal(links.job_id, 'PRI'); assert.equal(links.label_id, 'PRI');
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name='095_field_jobs_org.sql'"));
  assert.equal((await one("SELECT state FROM schema_migration_runs WHERE name='095_field_jobs_org.sql'")).state, 'complete');
});

test('labels: CRUD on Organize, assign on the job page (set + toggle), board chips and filter, Job Log lines', async () => {
  const a = await tenant('owner-a@example.com');
  const ins = await a.must('organize', { action: 'create-label', name: 'Insurance', color: '#1D4ED8' });
  assert.equal(ins.color, '#1d4ed8', 'color is normalized to lowercase hex');
  const rush = await a.must('organize', { action: 'create-label', name: 'Rush' });
  assert.equal(rush.color, org.DEFAULT_LABEL_COLOR);
  assert.equal((await a.act('organize', { action: 'create-label', name: 'insurance' })).statusCode, 409, 'names are unique, case-insensitive');
  assert.equal((await a.act('organize', { action: 'create-label', name: 'Bad', color: 'blue' })).statusCode, 400);
  assert.equal((await a.act('organize', { action: 'create-label', name: '' })).statusCode, 400);
  const j1 = await a.must('board', { action: 'create', customer_name: 'Dana Ross', address: '112 Main St, Richmond KY 40475' });
  const j2 = await a.must('board', { action: 'create', customer_name: 'Ann Lee' });
  const set = await a.must('job', { action: 'set-labels', job_id: j1.id, label_ids: [ins.id, rush.id] });
  assert.deepEqual(set.labels.map(l => l.name), ['Insurance', 'Rush']);
  const again = await a.must('job', { action: 'set-labels', job_id: j1.id, label_ids: [ins.id, rush.id] });
  assert.equal(again.changed, false, 'saving the same set writes nothing');
  await a.must('job', { action: 'set-labels', job_id: j1.id, label_ids: String(ins.id) });
  await a.must('job', { action: 'toggle-label', job_id: j2.id, label_id: rush.id });
  let page = await a.read('job', `&job=${j1.id}`);
  assert.deepEqual(page.extra.org.labels.map(l => l.name), ['Insurance']);
  assert.equal(page.extra.org.all_labels.length, 2);
  const board = await a.read('board');
  assert.deepEqual(board.extra.labels_by_job[j1.id].map(l => l.name), ['Insurance']);
  assert.deepEqual(board.extra.labels_by_job[j2.id].map(l => l.name), ['Rush']);
  assert.equal(board.extra.labels.find(l => l.id === ins.id).used, 1);
  const filtered = await a.read('board', `&label=${rush.id}`);
  assert.deepEqual(filtered.extra.jobs.map(j => j.id), [j2.id], 'board filters by label');
  assert.equal(filtered.extra.filters.label, rush.id);
  const said = (await logOf(j1.id, 'label')).map(l => l.said);
  assert.deepEqual(said, ['Labels: (none) → Insurance, Rush', 'Labels: Insurance, Rush → Insurance']);
  assert.deepEqual((await logOf(j2.id, 'label')).map(l => l.said), ['Label added: Rush']);
  await a.must('organize', { action: 'update-label', label_id: rush.id, name: 'Rush job', color: '#dc2626' });
  await a.must('organize', { action: 'delete-label', label_id: ins.id });
  assert.equal((await a.read('organize')).extra.labels.length, 1);
  assert.equal(await count('field_job_label_links'), 1, 'deleting a label removes its links');
  assert.match((await logOf(j1.id, 'label')).at(-1).said, /^Label removed: Insurance \(label deleted\)$/);
  const html = await a.html(`board`);
  assert.match(html, /style="background:#dc2626;color:#fff" title="Label">Rush job</, 'card carries the label chip');
  assert.match(html, /<select name="label">/);
  assert.match(await a.html(`job?job=${j1.id}`), /name="action" value="set-labels"/);
  assert.match(await a.html('organize?tab=labels'), /name="action" value="create-label"/);
});

test('smart group rules: evaluated in JS over the live jobs (status, label, created between, no price, city); manual groups hold what you add', async () => {
  const a = await tenant('owner-a@example.com');
  const ins = await a.must('organize', { action: 'create-label', name: 'Insurance' });
  const sold = await a.must('board', { action: 'create', customer_name: 'Dana Ross', address: '112 Main St, Richmond KY 40475', price: '1500', status: 'Sold' });
  const quote = await a.must('board', { action: 'create', customer_name: 'Ann Lee', address: '9 Oak Ln, Lexington, KY' });
  const noAddr = await a.must('board', { action: 'create', customer_name: 'Pat Moore', status: 'Scheduled' });
  await a.must('job', { action: 'set-labels', job_id: quote.id, label_ids: [ins.id] });
  // Pure rule evaluation.
  assert.equal(org.cityOf('112 Main St, Richmond KY 40475'), 'Richmond');
  assert.equal(org.cityOf('9 Oak Ln, Lexington, KY'), 'Lexington');
  assert.equal(org.cityOf('400 Elm, Berea KY'), 'Berea');
  assert.equal(org.cityOf('no comma here'), '');
  const today = field.businessDay().date;
  const job = { status: 'Sold', price_cents: 1500, address: '112 Main St, Richmond KY 40475', created_at: new Date() };
  assert.equal(org.matchesRules(job, { status_in: ['Sold', 'Scheduled'] }), true);
  assert.equal(org.matchesRules(job, { status_in: ['Paid'] }), false);
  assert.equal(org.matchesRules(job, { label_in: [ins.id] }, []), false);
  assert.equal(org.matchesRules(job, { label_in: [ins.id] }, [String(ins.id)]), true);
  assert.equal(org.matchesRules(job, { created_from: today, created_to: today }), true);
  assert.equal(org.matchesRules(job, { created_to: '2020-01-01' }), false);
  assert.equal(org.matchesRules(job, { no_price: true }), false);
  assert.equal(org.matchesRules({ ...job, price_cents: null }, { no_price: true }), true);
  assert.equal(org.matchesRules(job, { city: 'richmond' }), true);
  assert.equal(org.matchesRules(job, { city: 'Lexington' }), false);
  assert.equal(org.matchesRules(job, null), false);
  assert.throws(() => org.rulesOf({ rules: '{"color":"red"}' }), { statusCode: 400 });
  assert.throws(() => org.rulesOf({ rule_created_from: '2026-02-01', rule_created_to: '2026-01-01' }), { statusCode: 400 });
  assert.equal(org.rulesOf({ rule_city: '' }), null);
  // Through the page: form fields and JSON rules.
  const g1 = await a.must('organize', { action: 'create-group', name: 'Richmond work', kind: 'smart', rule_city: 'Richmond' });
  assert.deepEqual(g1.rules, { city: 'Richmond' });
  const g2 = await a.must('organize', { action: 'create-group', name: 'Unpriced or insured', kind: 'smart', rules: JSON.stringify({ no_price: true, label_in: [ins.id] }) });
  const g3 = await a.must('organize', { action: 'create-group', name: 'Open', kind: 'smart', rule_status: ['Sold', 'Scheduled'], rule_created_from: today });
  assert.equal((await a.act('organize', { action: 'create-group', name: 'Empty smart', kind: 'smart' })).statusCode, 400, 'a smart group needs a rule');
  assert.equal((await a.act('organize', { action: 'create-group', name: 'Richmond work', kind: 'manual' })).statusCode, 409);
  const manual = await a.must('organize', { action: 'create-group', name: 'My picks', kind: 'manual' });
  assert.equal(manual.rules, null);
  await a.must('organize', { action: 'add-to-group', group_id: manual.id, job_id: noAddr.id });
  await a.must('job', { action: 'add-to-group', group_id: manual.id, job_id: sold.id });
  assert.equal((await a.act('organize', { action: 'add-to-group', group_id: g1.id, job_id: sold.id })).statusCode, 400, 'a smart group picks its own jobs');
  const groups = (await a.read('organize', '&tab=groups')).extra.groups;
  const byName = Object.fromEntries(groups.map(g => [g.name, g]));
  assert.equal(byName['Richmond work'].count, 1);
  assert.equal(byName['Unpriced or insured'].count, 1, 'the quote has no price AND the label; the sold job has a price; the no-address job has no label');
  assert.equal(byName.Open.count, 2);
  assert.equal(byName['My picks'].count, 2);
  assert.equal(byName['Richmond work'].rules_text, 'city is Richmond');
  assert.match(byName['Unpriced or insured'].rules_text, /has label Insurance · has no price/);
  const members = (await a.read('organize', `&tab=groups&group=${g3.id}`)).extra.group;
  assert.deepEqual(members.jobs.map(j => j.id).sort(), [sold.id, noAddr.id].sort());
  const board = await a.read('board', `&group=${g1.id}`);
  assert.deepEqual(board.extra.jobs.map(j => j.id), [sold.id], 'board filters by group');
  // Rules follow the jobs: the sold job moves to Paid, leaving "Open".
  await a.must('board', { action: 'move', job_id: sold.id, status: 'Paid', expected_status: 'Sold' });
  assert.equal((await a.read('organize', '&tab=groups')).extra.groups.find(g => g.id === g3.id).count, 1);
  const onJob = (await a.read('job', `&job=${noAddr.id}`)).extra.org.groups.map(g => g.name).sort();
  assert.deepEqual(onJob, ['My picks', 'Open']);
  await a.must('organize', { action: 'update-group', group_id: g1.id, name: 'Richmond jobs', rule_city: 'Lexington' });
  assert.equal((await a.read('organize', `&tab=groups&group=${g1.id}`)).extra.group.jobs[0].id, quote.id);
  await a.must('organize', { action: 'remove-from-group', group_id: manual.id, job_id: sold.id });
  assert.deepEqual((await logOf(sold.id, 'group')).map(l => l.said), ['Added to group "My picks"', 'Removed from group "My picks"']);
  await a.must('organize', { action: 'delete-group', group_id: manual.id });
  assert.equal(await count('field_job_group_links'), 0);
  const html = await a.html('organize?tab=groups');
  assert.match(html, /Richmond jobs/); assert.match(html, /name="rule_city"/);
  const detail = await a.html(`organize?tab=groups&group=${g1.id}`);
  assert.match(detail, /Rules: city is Lexington/); assert.match(detail, new RegExp(quote.job_code));
  assert.match(await a.html(`organize?tab=groups&group=${g2.id}`), /name="action" value="update-group"/);
});

test('a job created at 00:30 ET lands on that ET day for "created between" rules, whatever the database server time zone', async () => {
  // Pins the DB clock instead of the wall clock: SET timestamp fakes NOW() on one connection. 2026-10-06 04:30 UTC is
  // 00:30 EDT on 2026-10-06. If the session ran in a local server zone, NOW() would be written as local wall time and
  // read back as UTC (src/db.js timezone 'Z'), landing the job on 2026-10-05 ET and out of the group.
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Lee Park', address: '1 Pine St, Richmond KY', status: 'Sold' });
  const conn = await getPool().getConnection();
  try {
    await conn.query('SET timestamp = ?', [Date.UTC(2026, 9, 6, 4, 30) / 1000]);
    await conn.query('UPDATE field_jobs SET created_at = NOW() WHERE id = ?', [job.id]);
    await conn.query('SET timestamp = DEFAULT');
  } finally { conn.release(); }
  const row = await one('SELECT created_at FROM field_jobs WHERE id = ?', [job.id]);
  assert.equal(new Date(row.created_at).toISOString(), '2026-10-06T04:30:00.000Z', 'DATETIME round-trips as UTC');
  assert.equal(field.businessDay(new Date(row.created_at)).date, '2026-10-06');
  const g = await a.must('organize', { action: 'create-group', name: 'Created Oct 6', kind: 'smart', rule_created_from: '2026-10-06', rule_created_to: '2026-10-06' });
  assert.equal((await a.read('organize', '&tab=groups')).extra.groups.find(x => x.id === g.id).count, 1);
});

test('job templates: a new job from a template takes the defaults, gets the labels and the checklists through addChecklistToJob; what the form sends wins', async () => {
  const a = await tenant('owner-a@example.com');
  const ins = await a.must('organize', { action: 'create-label', name: 'Insurance' });
  await a.must('checklists', { action: 'seed-starters' });
  const cls = (await a.read('checklists')).extra.templates;
  const inspection = cls.find(t => t.name === 'Roof inspection'); const walk = cls.find(t => t.name === 'Final walkthrough');
  const tpl = await a.must('organize', { action: 'create-job-template', name: 'Insurance reroof', status: 'Sold', type: 'reroof', lead_source: 'Adjuster', crew: 'A crew', description: 'Full replacement after storm', label_ids: [ins.id], checklist_template_ids: [inspection.id, walk.id] });
  assert.deepEqual(tpl.defaults, { status: 'Sold', type: 'Reroof', description: 'Full replacement after storm', lead_source: 'Adjuster', crew: 'A crew', labels: [ins.id], checklist_templates: [inspection.id, walk.id] });
  assert.equal((await a.act('organize', { action: 'create-job-template', name: 'Bad', status: 'Done-ish' })).statusCode, 400);
  assert.equal((await a.act('organize', { action: 'create-job-template', name: 'Bad', checklist_template_ids: [999999] })).statusCode, 404);
  assert.equal((await a.act('organize', { action: 'create-job-template', name: 'insurance REROOF' })).statusCode, 409);
  const job = await a.must('board', { action: 'create-from-template', template_id: tpl.id, customer_name: 'Hollis Marlowe', address: '5 Pine Ct, Richmond KY', price: '12,000', lead_source: 'Referral' });
  assert.equal(job.status, 'Sold'); assert.equal(job.type, 'Reroof'); assert.equal(job.crew, 'A crew');
  assert.equal(job.lead_source, 'Referral', 'the form value wins over the template default');
  assert.equal(job.description, 'Full replacement after storm');
  assert.equal(Number(job.price_cents), 1200000);
  assert.equal(job.template, 'Insurance reroof'); assert.equal(job.checklists, 2); assert.deepEqual(job.checklists_skipped, []);
  const rec = (await a.read('job', `&job=${job.id}&tab=checklists`)).extra.record;
  assert.deepEqual(rec.checklists.map(c => c.name), ['Roof inspection', 'Final walkthrough']);
  assert.equal(rec.checklists[0].items.length, 8);
  assert.deepEqual((await a.read('job', `&job=${job.id}`)).extra.org.labels.map(l => l.name), ['Insurance']);
  assert.match((await logOf(job.id, 'template'))[0].said, /^Created from template "Insurance reroof"; labels: Insurance$/);
  assert.equal((await logOf(job.id, 'checklist')).length, 2);
  // An archived checklist template is skipped and named, never a failure.
  await a.must('checklists', { action: 'archive-template', template_id: walk.id });
  const job2 = await a.must('board', { action: 'create-from-template', template_id: tpl.id, customer_name: 'Second Marlowe' });
  assert.equal(job2.checklists, 1); assert.equal(job2.checklists_skipped.length, 1);
  assert.equal(job2.address, '', 'a template job without an address is allowed');
  const list = (await a.read('organize', '&tab=templates')).extra.templates;
  assert.equal(list[0].used, 2);
  assert.deepEqual(list[0].labels.map(l => l.name), ['Insurance']);
  await a.must('organize', { action: 'update-job-template', template_id: tpl.id, name: 'Insurance reroof', status: 'Scheduled', label_ids: [] });
  const edited = (await a.read('organize', `&tab=templates&template=${tpl.id}`)).extra.template;
  assert.deepEqual(edited.defaults, { status: 'Scheduled' }, 'the editor posts the whole form; blanks are removed');
  await a.must('organize', { action: 'archive-job-template', template_id: tpl.id });
  assert.equal((await a.act('board', { action: 'create-from-template', template_id: tpl.id, customer_name: 'X' })).statusCode, 409);
  assert.equal((await a.read('organize', '&tab=templates')).extra.templates.length, 0);
  assert.equal((await a.read('organize', '&tab=templates&archived=1')).extra.templates.length, 1);
  await a.must('organize', { action: 'restore-job-template', template_id: tpl.id });
  const html = await a.html('board');
  assert.match(html, /name="action" value="create-from-template"/);
  assert.match(html, /Insurance reroof/);
  const tplPage = await a.html('organize?tab=templates');
  assert.match(tplPage, /name="action" value="create-job-template"/); assert.match(tplPage, /Insurance reroof/);
  const edit = await a.html(`organize?tab=templates&template=${tpl.id}`);
  assert.match(edit, /Edit job template: Insurance reroof/); assert.match(edit, /<option selected>Scheduled<\/option>/);
  assert.match(await a.html('organize?tab=templates&archived=1'), /Archived job templates/);
});

test('merge moves every line type, labels, groups and custom values to the survivor, fills blank fields, trashes the other job, logs both, and is idempotent', async () => {
  const a = await tenant('owner-a@example.com');
  const lbl = await a.must('organize', { action: 'create-label', name: 'Warranty' });
  const grp = await a.must('organize', { action: 'create-group', name: 'Picks', kind: 'manual' });
  const cf = await a.must('organize', { action: 'create-field', name: 'Permit #', kind: 'text' });
  const keep = await a.must('board', { action: 'create', customer_name: 'Dana Ross', price: '9000' });
  const dup = await a.must('board', { action: 'create', customer_name: 'Dana Ross', address: '112 Main St, Richmond KY', date_contract: '2026-03-01' });
  await field.addBid(a.scope, { job_id: keep.id, label: 'Keep option', amount: '9000' });
  await field.pickBid(a.scope, { bid_id: (await one('SELECT id FROM field_bids WHERE job_id=?', [keep.id])).id });
  await field.addBid(a.scope, { job_id: dup.id, label: 'Dup option', amount: '8000' });
  await field.pickBid(a.scope, { bid_id: (await one('SELECT id FROM field_bids WHERE job_id=?', [dup.id])).id });
  await field.addCost(a.scope, { job_id: dup.id, materials: '400' });
  await field.addAp(a.scope, { job_id: dup.id, supplier: 'ABC Supply', amount: '400' });
  await field.addAr(a.scope, { job_id: dup.id, amount: '8000', paid: '1000' });
  await a.must('job', { action: 'add-checklist', job_id: dup.id, name: 'Punch', items: 'A\nB' });
  const w = await field.createWorker(a.scope, { name: 'Jose', rate: '30' });
  await field.addTimeEntry(a.scope, { job_id: dup.id, worker_id: w.id, date: '2026-10-01', minutes: '60' });
  await a.must('job', { action: 'set-labels', job_id: dup.id, label_ids: [lbl.id] });
  await a.must('job', { action: 'add-to-group', group_id: grp.id, job_id: dup.id });
  await a.must('job', { action: 'set-custom-values', job_id: dup.id, [`cf_${cf.id}`]: 'P-77' });
  await a.must('job', { action: 'star', job_id: dup.id, starred: 1 });
  const loc = await q("INSERT INTO field_stock_locations (workspace_id,project_id,kind,name,job_id) VALUES (?,?,'job','Delivery',?)", [a.workspaceId, a.projectId, dup.id]);
  const transfer = await q("INSERT INTO field_stock_transfers (workspace_id,project_id,kind,to_location_id,job_id,moved_on) VALUES (?,?,'to_job',?,?,'2026-11-29')", [a.workspaceId, a.projectId, loc.insertId, dup.id]);
  const dupLogs = await count('field_log', 'job_id=?', [dup.id]);
  const keepLogs = await count('field_log', 'job_id=?', [keep.id]);
  assert.ok(dupLogs >= 8);

  assert.equal((await a.act('job', { action: 'merge', job_id: keep.id, merge_job_id: keep.id })).statusCode, 400);
  const r = await a.must('job', { action: 'merge', job_id: keep.id, merge_job_id: dup.id });
  assert.equal(r.already_merged, false);
  const moved = { ...r.moved }; if (moved.crm_documents === 0) delete moved.crm_documents; // 104: documents column, none on this job
  assert.deepEqual(moved, { field_bids: 1, field_costs: 1, field_ap: 1, field_ar: 1, field_log: dupLogs, field_stock_locations: 1, field_stock_transfers: 1, field_checklists: 1, field_time_entries: 1, field_photos: 0, field_photo_pairs: 0, field_photo_reports: 0, field_photo_comments: 0, labels: 1, groups: 1, custom_values: 1 });
  assert.deepEqual(r.filled.sort(), ['address', 'date_contract', 'starred']);
  for (const t of ['field_bids', 'field_costs', 'field_ap', 'field_ar', 'field_checklists', 'field_time_entries']) assert.equal(await count(t, 'job_id=?', [dup.id]), 0, `${t} left the merged job`);
  assert.equal(await count('field_bids', 'job_id=? AND picked=1', [keep.id]), 1, 'only the survivor\'s picked option stays picked');
  assert.equal(Number((await one('SELECT price_cents FROM field_jobs WHERE id=?', [keep.id])).price_cents), 900000, 'the survivor\'s price is never overwritten');
  assert.equal(Number((await one('SELECT job_id FROM field_stock_locations WHERE id=?', [loc.insertId])).job_id), keep.id);
  const movedTransfer = await one('SELECT job_id,to_location_id FROM field_stock_transfers WHERE id=?', [transfer.insertId]);
  assert.equal(Number(movedTransfer.job_id), keep.id);
  assert.equal(Number(movedTransfer.to_location_id), loc.insertId);
  const kept = await one('SELECT * FROM field_jobs WHERE id=?', [keep.id]);
  assert.equal(kept.address, '112 Main St, Richmond KY'); assert.equal(field.fmtDate(kept.date_contract), '2026-03-01'); assert.equal(Number(kept.starred), 1);
  const gone = await one('SELECT * FROM field_jobs WHERE id=?', [dup.id]);
  assert.ok(gone.deleted_at); assert.equal(Number(gone.merged_into_id), keep.id);
  const rec = await field.readJob(a.scope, keep.id);
  assert.equal(rec.bids.length, 2); assert.equal(rec.costs.length, 1); assert.equal(rec.ap.length, 1); assert.equal(rec.ar.length, 1); assert.equal(rec.checklists.length, 1); assert.equal(rec.time.entries.length, 1);
  assert.equal(rec.totals.balance_due, 700000);
  assert.match(rec.log[0].said, new RegExp(`^Merged ${dup.job_code} into ${keep.job_code}: 1 bid option, 1 costing line, 1 payable, 1 receivable, ${dupLogs} log entries, 1 checklist, 1 time entry, 1 stock location, 1 stock transfer, 1 label, 1 group, 1 custom value moved; filled from it: Address 112 Main St, Richmond KY, Contract Date 2026-03-01$`));
  assert.match((await logOf(dup.id, 'merge'))[0].said, new RegExp(`^Merged into ${keep.job_code}; this job is in the trash`));
  assert.equal(await count('field_log', 'job_id=?', [dup.id]), 1, 'the merged job keeps only its closing line');
  const o = (await a.read('job', `&job=${keep.id}`)).extra.org;
  assert.deepEqual(o.labels.map(l => l.name), ['Warranty']); assert.deepEqual(o.groups.map(g => g.name), ['Picks']);
  assert.equal(o.custom[0].value, 'P-77'); assert.deepEqual(o.merged_from.map(m => m.job_code), [dup.job_code]);
  assert.equal((await a.read('job', `&job=${dup.id}`)).extra.org.merged_into.id, keep.id);
  // Idempotent: the same merge again changes nothing and says so; the merged job cannot be merged a second time elsewhere.
  const again = await a.must('job', { action: 'merge', job_id: keep.id, merge_job_id: dup.id });
  assert.equal(again.already_merged, true);
  assert.equal(await count('field_log', 'job_id=?', [keep.id]), keepLogs + dupLogs + 1, 'own lines + moved lines + one merge line; the repeat wrote nothing');
  const third = await a.must('board', { action: 'create', customer_name: 'Third' });
  assert.equal((await a.act('job', { action: 'merge', job_id: third.id, merge_job_id: dup.id })).statusCode, 409, 'a trashed job is not merged again');
  assert.equal((await a.act('job', { action: 'merge', job_id: dup.id, merge_job_id: third.id })).statusCode, 409, 'a trashed job cannot be a survivor');
  const profit = await field.jobProfit(a.scope, {});
  assert.deepEqual(profit.rows.map(x => x.id).sort(), [keep.id, third.id].sort(), 'the merged job is out of Job Profit');
  assert.equal(profit.rows.find(x => x.id === keep.id).received_cents, 100000);
  assert.equal((await a.read('trash')).extra.jobs[0].merged_into_code, keep.job_code);
});

test('trash hides a job from the board, listJobs, Job Profit, Customers and Checklists; writes are refused; restore brings it back; permanent delete is owner-only and only from the trash', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross', price: '1500' });
  const other = await a.must('board', { action: 'create', customer_name: 'Ann Lee', price: '500' });
  await field.addAr(a.scope, { job_id: job.id, amount: '1500', paid: '1500' });
  await a.must('job', { action: 'add-checklist', job_id: job.id, name: 'Punch', items: 'A' });
  const before = { board: (await a.read('board')).extra.jobs.length, profit: (await field.jobProfit(a.scope, {})).totals.price_cents, customers: (await a.read('customers')).extra.customers.find(c => c.name === 'Dana Ross').paid_cents };
  assert.deepEqual(before, { board: 2, profit: 200000, customers: 150000 });
  // Stress #20 (owner decision, Dec 8): a job with recorded payments refuses the trash
  // outright — 409 cannot_trash_paid_job — so the lifecycle below first clears the
  // payment (fixture surgery; in the product the operator voids/refunds it instead).
  const refused = await a.act('job', { action: 'trash', job_id: job.id });
  assert.equal(refused.statusCode, 409, refused.body);
  assert.equal(refused.json().error_code, 'cannot_trash_paid_job');
  assert.equal((await a.read('board')).extra.jobs.length, 2, 'the refused trash changed nothing');
  await q('UPDATE field_ar SET paid_cents=0 WHERE job_id=?', [job.id]);
  const t = await a.must('job', { action: 'trash', job_id: job.id });
  assert.equal(t.changed, true);
  assert.equal((await a.read('board')).extra.jobs.length, 1, 'trashed job leaves the board');
  assert.equal((await field.listJobs(a.scope, {})).length, 1, 'listJobs excludes it by default');
  const profit = await field.jobProfit(a.scope, { archived: true });
  assert.equal(profit.totals.price_cents, 50000, 'Job Profit excludes it even with archived=1');
  assert.equal(profit.rows.length, 1);
  assert.equal((await a.read('customers')).extra.customers.find(c => c.name === 'Dana Ross').paid_cents, 0, 'Customers no longer counts its receivables');
  assert.equal((await a.read('customers')).extra.customers.find(c => c.name === 'Dana Ross').jobs, 0);
  assert.equal((await a.read('checklists')).extra.job_checklists.length, 0, 'Checklists page drops its lists');
  assert.equal((await a.read('board')).kpis.find(k => k.label === 'Open value').value, '$500.00');
  const rec = await field.readJob(a.scope, job.id);
  assert.ok(rec.job.deleted_at, 'a trashed job can still be read (the Trash and its own page need it)');
  assert.equal((await a.act('job', { action: 'update', job_id: job.id, revision: rec.job.revision, crew: 'X' })).statusCode, 409, 'writes are refused in the trash');
  assert.equal((await a.act('job', { action: 'add-bid', job_id: job.id, label: 'x', amount: '1' })).statusCode, 409);
  assert.equal((await a.act('board', { action: 'move', job_id: job.id, status: 'Sold', expected_status: 'Needs Bid' })).statusCode, 409);
  assert.equal((await a.act('job', { action: 'set-labels', job_id: job.id, label_ids: [] })).statusCode, 409);
  assert.equal((await a.act('job', { action: 'star', job_id: job.id, starred: 1 })).statusCode, 409);
  assert.equal((await a.must('job', { action: 'trash', job_id: job.id })).changed, false, 'trashing twice is a no-op');
  const trash = await a.read('trash');
  assert.deepEqual(trash.extra.jobs.map(j => j.id), [job.id]);
  assert.equal(trash.extra.is_owner, true);
  const page = await a.html(`job?job=${job.id}`);
  assert.match(page, /in the trash/); assert.match(page, /name="action" value="restore"/); assert.doesNotMatch(page, /name="action" value="merge"/);
  assert.match(await a.html('trash'), /Delete permanently/);
  // Permanent delete: refused while live, refused for a non-owner, allowed for the owner from the trash.
  assert.equal((await a.act('trash', { action: 'purge', job_id: other.id })).statusCode, 409, 'only a job in the trash can be deleted permanently');
  await assert.rejects(org.purgeJob({ ...a.scope, role: 'member' }, { job_id: job.id }), { statusCode: 403 });
  assert.ok(await one('SELECT id FROM field_jobs WHERE id=?', [job.id]), 'the 403 changed nothing');
  // Restore first, check it is back, then trash and purge. (Put the fixture payment back
  // before the restore checks, which assert the paid totals return with the job.)
  await q('UPDATE field_ar SET paid_cents=150000 WHERE job_id=?', [job.id]);
  const restored = await a.must('trash', { action: 'restore', job_id: job.id });
  assert.equal(restored.id, job.id);
  assert.equal((await a.act('trash', { action: 'restore', job_id: job.id })).statusCode, 409, 'restoring a live job is a 409');
  assert.equal((await a.read('board')).extra.jobs.length, 2);
  assert.equal((await field.jobProfit(a.scope, {})).totals.price_cents, 200000);
  assert.equal((await a.read('customers')).extra.customers.find(c => c.name === 'Dana Ross').paid_cents, 150000);
  assert.equal((await a.read('checklists')).extra.job_checklists.length, 1);
  assert.deepEqual((await logOf(job.id, 'trash')).map(l => l.said), [`Moved ${job.job_code} to the trash`, `Restored ${job.job_code} from the trash`]);
  await q('UPDATE field_ar SET paid_cents=0 WHERE job_id=?', [job.id]); // #20: unpaid before the final trash + purge
  await a.must('job', { action: 'trash', job_id: job.id });
  const purged = await a.must('trash', { action: 'purge', job_id: job.id });
  assert.equal(purged.deleted, true);
  assert.equal(await one('SELECT id FROM field_jobs WHERE id=?', [job.id]), null);
  for (const tbl of ['field_ar', 'field_checklists', 'field_log']) assert.equal(await count(tbl, 'job_id=?', [job.id]), 0, `${tbl} rows went with the job`);
  assert.equal(await count('field_checklist_items'), 0);
  const projectLine = await one("SELECT said FROM field_log WHERE job_id IS NULL AND kind='trash' AND project_id=?", [a.projectId]);
  assert.match(projectLine.said, new RegExp(`^Permanently deleted ${job.job_code} \\(Dana Ross\\): 1 receivable, \\d+ log entr(y|ies), 1 checklist$`));
  assert.equal((await a.b.get(`/field/job?format=json&project=${a.projectId}&job=${job.id}`)).statusCode, 404);
  // A member of the workspace cannot purge through the page either.
  const m = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [a.workspaceId, 'member-a@example.com', 'x', 'Member', 'member']);
  const mb = createBrowser(app, { cookie: `rh_session=${session(m.insertId, a.workspaceId)}` });
  await a.must('job', { action: 'trash', job_id: other.id });
  const denied = await mb.post(`/field/trash?format=json&project=${a.projectId}`, { action: 'purge', job_id: other.id });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.ok(await one('SELECT id FROM field_jobs WHERE id=?', [other.id]));
  const mpage = await mb.get(`/field/trash?project=${a.projectId}`);
  assert.equal(mpage.statusCode, 200);
  assert.doesNotMatch(mpage.body, /Delete permanently/, 'the member does not see the button');
  assert.match(mpage.body, /Only the workspace owner can delete a job permanently/);
});

test('starring toggles, logs, survives archive, and the board filters to Starred', async () => {
  const a = await tenant('owner-a@example.com');
  const j1 = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const j2 = await a.must('board', { action: 'create', customer_name: 'Ann Lee' });
  const s = await a.must('board', { action: 'star', job_id: j1.id, starred: '1' });
  assert.deepEqual([s.starred, s.changed], [1, true]);
  assert.equal((await a.must('board', { action: 'star', job_id: j1.id, starred: '1' })).changed, false);
  assert.equal((await a.act('board', { action: 'star', job_id: j1.id, starred: 'maybe' })).statusCode, 400);
  let board = await a.read('board', '&starred=1');
  assert.deepEqual(board.extra.jobs.map(j => j.id), [j1.id]);
  assert.equal(board.extra.starred_count, 1);
  assert.equal((await a.read('board')).extra.jobs.length, 2, 'without the filter every job shows');
  await a.must('job', { action: 'star', job_id: j1.id, starred: 0 });
  assert.equal((await a.read('board', '&starred=1')).extra.jobs.length, 0);
  assert.deepEqual((await logOf(j1.id, 'star')).map(l => l.said), [`Starred ${j1.job_code}`, `Unstarred ${j1.job_code}`]);
  await a.must('job', { action: 'archive', job_id: j2.id });
  await a.must('job', { action: 'star', job_id: j2.id, starred: 1 });
  assert.equal(Number((await one('SELECT starred FROM field_jobs WHERE id=?', [j2.id])).starred), 1, 'an archived job can still be starred');
  const html = await a.html('board');
  assert.match(html, /name="action" value="star"/); assert.match(html, /aria-pressed="false"/);
  assert.match(html, /name="starred" value="1"[^>]*>\s*Starred/);
});

test('a job without a street address is allowed, badged on the board and the job page, counted on the map, and filterable', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  assert.equal(job.address, '');
  const withAddr = await a.must('board', { action: 'create', customer_name: 'Ann Lee', address: '9 Oak Ln, Lexington KY' });
  const board = await a.html('board');
  const cardOf = id => {
    const card = board.match(new RegExp(`<article class="panel field-card"[^>]*data-job="${id}"[\\s\\S]*?</article>`));
    assert.ok(card, `job ${id} has a board card`);
    return card[0];
  };
  const badge = /<span class="chip chip-warn">no address<\/span>/;
  assert.match(cardOf(job.id), badge);
  assert.doesNotMatch(cardOf(withAddr.id), badge);
  const filtered = await a.read('board', '&no_address=1');
  assert.deepEqual(filtered.extra.jobs.map(j => j.id), [job.id]);
  assert.equal(filtered.extra.no_address_count, 1);
  const page = await a.html(`job?job=${job.id}`);
  assert.match(page, /<span class="chip chip-warn">no address<\/span>/); assert.match(page, /No street address yet/);
  const map = await a.read('map');
  assert.equal(map.extra.no_address, 1); assert.equal(map.extra.unlocated, 1); assert.equal(map.extra.pins.length, 0);
  await a.must('job', { action: 'update', job_id: job.id, revision: job.revision, address: '1 Elm St, Berea KY' });
  assert.equal((await a.read('board', '&no_address=1')).extra.jobs.length, 0);
});

test('custom fields: define per project (kinds, options, show_on_card), edit values on the job page with validation, log, and show on the board card', async () => {
  const a = await tenant('owner-a@example.com');
  const permit = await a.must('organize', { action: 'create-field', name: 'Permit #', kind: 'text', show_on_card: '1' });
  const carrier = await a.must('organize', { action: 'create-field', name: 'Carrier', kind: 'select', options: 'State Farm\nAllstate, Erie' });
  const due = await a.must('organize', { action: 'create-field', name: 'Adjuster visit', kind: 'date' });
  const sq = await a.must('organize', { action: 'create-field', name: 'Deck boards', kind: 'number', show_on_card: 1 });
  const gate = await a.must('organize', { action: 'create-field', name: 'Gated', kind: 'checkbox', show_on_card: 1 });
  assert.deepEqual(carrier.options, ['State Farm', 'Allstate', 'Erie']);
  assert.deepEqual([permit.position, carrier.position, due.position, sq.position, gate.position], [1, 2, 3, 4, 5]);
  assert.equal((await a.act('organize', { action: 'create-field', name: 'Empty select', kind: 'select' })).statusCode, 400);
  assert.equal((await a.act('organize', { action: 'create-field', name: 'permit #' })).statusCode, 409);
  assert.equal((await a.act('organize', { action: 'create-field', name: 'X', kind: 'photo' })).statusCode, 400);
  assert.equal((await a.act('organize', { action: 'update-field', field_id: permit.id, kind: 'number' })).statusCode, 400, 'a field keeps its kind');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  const saved = await a.must('job', { action: 'set-custom-values', job_id: job.id, cf_form: '1', [`cf_${permit.id}`]: ' P-2026-77 ', [`cf_${carrier.id}`]: 'erie', [`cf_${due.id}`]: '10/9/2026', [`cf_${sq.id}`]: '1,250', [`cf_${gate.id}`]: '1' });
  assert.equal(saved.changed, 5);
  let custom = (await a.read('job', `&job=${job.id}`)).extra.org.custom;
  assert.deepEqual(custom.map(c => [c.name, c.value, c.display]), [['Permit #', 'P-2026-77', 'P-2026-77'], ['Carrier', 'Erie', 'Erie'], ['Adjuster visit', '2026-10-09', '2026-10-09'], ['Deck boards', '1250', '1250'], ['Gated', '1', 'yes']]);
  assert.equal((await a.act('job', { action: 'set-custom-values', job_id: job.id, [`cf_${sq.id}`]: 'about twelve' })).statusCode, 400);
  assert.equal((await a.act('job', { action: 'set-custom-values', job_id: job.id, [`cf_${carrier.id}`]: 'Geico' })).statusCode, 400);
  assert.equal((await a.act('job', { action: 'set-custom-values', job_id: job.id, [`cf_${due.id}`]: 'next week' })).statusCode, 400);
  assert.equal(await count('field_job_custom_values'), 5, 'a refused value changed nothing');
  // Whole form without the checkbox = unchecked; partial post leaves the others alone; values map works for the API.
  const again = await a.must('job', { action: 'set-custom-values', job_id: job.id, cf_form: '1', [`cf_${permit.id}`]: 'P-2026-77', [`cf_${carrier.id}`]: 'Erie', [`cf_${due.id}`]: '2026-10-09', [`cf_${sq.id}`]: '1250' });
  assert.equal(again.changed, 1, 'only the checkbox changed (unchecked)');
  await a.must('job', { action: 'set-custom-values', job_id: job.id, values: JSON.stringify({ [permit.id]: '' }) });
  custom = (await a.read('job', `&job=${job.id}`)).extra.org.custom;
  assert.equal(custom[0].value, null); assert.equal(custom[1].value, 'Erie'); assert.equal(custom[4].display, 'no');
  const said = (await logOf(job.id, 'custom_field')).map(l => l.said);
  assert.equal(said[0], 'Permit #: (blank) → P-2026-77; Carrier: (blank) → Erie; Adjuster visit: (blank) → 2026-10-09; Deck boards: (blank) → 1250; Gated: (blank) → yes');
  assert.equal(said[1], 'Gated: yes → no'); assert.equal(said[2], 'Permit #: P-2026-77 → (blank)');
  const board = await a.read('board');
  assert.deepEqual(board.extra.card_values[job.id].map(v => `${v.name}: ${v.display}`), ['Deck boards: 1250'], 'only show_on_card fields with a value (an unchecked checkbox is not shown)');
  await a.must('organize', { action: 'update-field', field_id: carrier.id, name: 'Insurance carrier', options: 'Erie, Allstate', show_on_card: '1', position: 1 });
  const fields = (await a.read('organize', '&tab=fields')).extra.fields;
  assert.equal(fields[0].name, 'Insurance carrier'); assert.deepEqual(fields[0].options, ['Erie', 'Allstate']); assert.equal(fields[0].show_on_card, 1); assert.equal(fields[0].used, 1);
  assert.match(await a.html('board'), /Insurance carrier: Erie · Deck boards: 1250/);
  await a.must('organize', { action: 'archive-field', field_id: permit.id });
  assert.equal((await a.read('job', `&job=${job.id}`)).extra.org.custom.length, 4, 'archived fields leave the job page');
  assert.equal((await a.read('organize', '&tab=fields&archived=1')).extra.fields.length, 1);
  await a.must('organize', { action: 'restore-field', field_id: permit.id });
  assert.equal((await a.read('job', `&job=${job.id}`)).extra.org.custom.length, 5);
  const page = await a.html(`job?job=${job.id}`);
  assert.match(page, /name="action" value="set-custom-values"/); assert.match(page, new RegExp(`<select name="cf_${carrier.id}">`)); assert.match(page, new RegExp(`type="checkbox" name="cf_${gate.id}"`));
  assert.match(await a.html('organize?tab=fields'), /name="action" value="create-field"/);
});

test('Job Map: honest "geocoding off" state by default, pins only for jobs with lat/lng, Leaflet from a CDN and OSM tiles; the geocoder respects 1 req/s and caches', async () => {
  const a = await tenant('owner-a@example.com');
  const j1 = await a.must('board', { action: 'create', customer_name: 'Dana Ross', address: '112 Main St, Richmond KY 40475' });
  const j2 = await a.must('board', { action: 'create', customer_name: 'Ann Lee', address: '9 Oak Ln, Lexington KY' });
  await a.must('board', { action: 'create', customer_name: 'Pat Moore' });
  await q('UPDATE field_jobs SET lat=37.7479, lng=-84.2947 WHERE id=?', [j1.id]);
  assert.equal(org.geocodeEnabled(), false, 'GEOCODE_ENABLED is unset in tests');
  const map = await a.read('map');
  assert.equal(map.extra.geocoding.enabled, false);
  assert.deepEqual(map.extra.geocoding, { enabled: false, attempted: 0, found: 0, pending: 1, errors: [] });
  assert.equal(map.extra.pins.length, 1); assert.equal(map.extra.pins[0].job_code, j1.job_code); assert.equal(map.extra.pins[0].lat, 37.7479);
  assert.equal(map.extra.unlocated, 1); assert.equal(map.extra.no_address, 1);
  assert.deepEqual(map.kpis.map(k => [k.label, k.value]), [['Jobs on the map', 1], ['Address, not located yet', 1], ['No address', 1]]);
  assert.equal(map.kpis[1].sub, 'geocoding is off');
  assert.equal((await one('SELECT lat FROM field_jobs WHERE id=?', [j2.id])).lat, null, 'nothing was geocoded');
  const html = await a.html('map');
  assert.match(html, /<strong>Geocoding is off\.<\/strong>/);
  assert.match(html, /<code>GEOCODE_ENABLED=1<\/code>/);
  assert.match(html, /unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.js/);
  assert.match(html, /tile\.openstreetmap\.org/);
  assert.match(html, /id="field-map"/);
  assert.match(html, new RegExp(`"job_code":"${j1.job_code}"`));
  assert.doesNotMatch(html, new RegExp(`"job_code":"${j2.job_code}"`), 'an unlocated job is never pinned');
  // The geocoder itself, with a fake fetcher and clock: one request per second, lat/lng cached, misses stamped.
  // The hit is house-level (BUG-056): since the 10/12 live check the map path pins only rooftop/range answers, as geocodeJob does.
  const calls = []; let clock = 1_000_000; const sleeps = [];
  const fetcher = async (url) => { calls.push(url); const miss = /Oak/.test(decodeURIComponent(url)); return { ok: true, json: async () => (miss ? [] : [{ lat: '38.0406', lon: '-84.5037', category: 'building', type: 'house', place_rank: 30 }]) }; };
  const opts = { enabled: true, fetcher, now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms; } };
  const jobs = await field.listJobs(a.scope, {});
  const r1 = await org.geocodePending(a.scope, jobs, { ...opts, limit: 5 });
  assert.deepEqual([r1.attempted, r1.found, r1.pending], [1, 0, 0], 'only the job with an address and no lat/lng is tried; the miss is stamped so it is not retried');
  assert.equal(calls.length, 1); assert.match(calls[0], /^https:\/\/nominatim\.openstreetmap\.org\/search\?/); assert.match(calls[0], /format=jsonv2/);
  const stamped = await one('SELECT lat, geocoded_at FROM field_jobs WHERE id=?', [j2.id]);
  assert.equal(stamped.lat, null); assert.ok(stamped.geocoded_at);
  await q('UPDATE field_jobs SET address=? WHERE id=?', ['200 W Main, Lexington KY', j2.id]);
  await q('UPDATE field_jobs SET geocoded_at=DATE_SUB(NOW(), INTERVAL 8 DAY) WHERE id=?', [j2.id]);
  const r2 = await org.geocodePending(a.scope, await field.listJobs(a.scope, {}), opts);
  assert.deepEqual([r2.attempted, r2.found], [1, 1]);
  assert.ok(sleeps.length >= 1 && sleeps.every(ms => ms > 0 && ms <= 1000), `the second request waited for the 1 req/s window: ${sleeps}`);
  const hit = await one('SELECT lat, lng FROM field_jobs WHERE id=?', [j2.id]);
  assert.equal(Number(hit.lat), 38.0406); assert.equal(Number(hit.lng), -84.5037);
  const r3 = await org.geocodePending(a.scope, await field.listJobs(a.scope, {}), opts);
  assert.equal(r3.attempted, 0, 'a located job is never sent again');
  const failing = async () => ({ ok: false, status: 503 });
  org.clearGeocodeCache?.();
  await q('UPDATE field_jobs SET lat=NULL, lng=NULL, geocoded_at=NULL WHERE id=?', [j2.id]);
  const r4 = await org.geocodePending(a.scope, await field.listJobs(a.scope, {}), { ...opts, fetcher: failing });
  assert.equal(r4.attempted, 0); assert.equal(r4.errors.length, 1); assert.match(r4.errors[0], /503/);
  assert.equal((await one('SELECT geocoded_at FROM field_jobs WHERE id=?', [j2.id])).geocoded_at, null, 'a network error stamps nothing');
  assert.equal((await org.mapData(a.scope, opts)).pins.length, 2, 'with geocoding on, the second job is located and pinned');
});

test('Timeline tab: field_log by Eastern day, newest first, internal only', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross', price: '1500' });
  await a.must('job', { action: 'add-note', job_id: job.id, said: 'Called the customer', next_action: 'Send bid' });
  await a.must('job', { action: 'star', job_id: job.id, starred: 1 });
  await q("UPDATE field_log SET created_at=DATE_SUB(created_at, INTERVAL 3 DAY) WHERE job_id=? AND kind='new_job'", [job.id]);
  const page = await a.read('job', `&job=${job.id}&tab=timeline`);
  const days = page.extra.timeline;
  assert.equal(days.length, 2);
  assert.ok(days[0].date > days[1].date, 'newest day first');
  assert.deepEqual(days[0].entries.map(e => e.kind), ['star', 'note']);
  assert.equal(days[0].entries[1].next_action, 'Send bid');
  assert.match(days[0].entries[0].time, /^\d{2}:\d{2}$/);
  assert.deepEqual(days[1].entries.map(e => e.kind), ['new_job']);
  assert.match(days[1].label, /^\w{3}, \w{3} \d{1,2}, \d{4}$/);
  assert.equal((await a.read('job', `&job=${job.id}`)).extra.timeline.length, 0, 'the timeline is only built on its own tab');
  const html = await a.html(`job?job=${job.id}&tab=timeline`);
  assert.match(html, /class="panel field-timeline"/); assert.match(html, /Called the customer/); assert.match(html, /Internal: nothing here is shared with the customer/);
  assert.match(html, /tab=timeline"\s+aria-current="page"/);
  const pure = org.timelineOf([{ id: 1, kind: 'note', said: 'x', created_at: new Date('2026-10-04T15:00:00Z'), source: 'app' }, { id: 2, kind: 'note', said: 'y', created_at: new Date('2026-10-04T02:00:00Z'), source: 'app' }]);
  assert.deepEqual(pure.map(d => d.date), ['2026-10-04', '2026-10-03'], '02:00 UTC on Oct 4 is still Oct 3 in Eastern time');
});

test('project scoping: another workspace or project never sees or touches labels, groups, templates, fields, trash or merges', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const lbl = await a.must('organize', { action: 'create-label', name: 'Private' });
  const grp = await a.must('organize', { action: 'create-group', name: 'Picks', kind: 'manual' });
  const tpl = await a.must('organize', { action: 'create-job-template', name: 'T', status: 'Sold' });
  const cf = await a.must('organize', { action: 'create-field', name: 'Permit #' });
  const jobA = await a.must('board', { action: 'create', customer_name: 'Private A' });
  const jobA2 = await a.must('board', { action: 'create', customer_name: 'Private A2' });
  await a.must('job', { action: 'trash', job_id: jobA2.id });
  const jobB = await b.must('board', { action: 'create', customer_name: 'Private B' });
  const o = await b.read('organize');
  assert.deepEqual([o.extra.labels.length, o.extra.groups.length, o.extra.templates.length, o.extra.fields.length], [0, 0, 0, 0]);
  assert.equal((await b.read('trash')).extra.jobs.length, 0);
  assert.equal((await b.read('map')).extra.jobs, 1);
  assert.equal((await b.act('job', { action: 'set-labels', job_id: jobB.id, label_ids: [lbl.id] })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'toggle-label', job_id: jobB.id, label_id: lbl.id })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'add-to-group', job_id: jobB.id, group_id: grp.id })).statusCode, 404);
  assert.equal((await b.act('board', { action: 'create-from-template', template_id: tpl.id, customer_name: 'X' })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'set-custom-values', job_id: jobB.id, [`cf_${cf.id}`]: 'x' })).statusCode, 200, 'another project\'s fields are simply not there');
  assert.equal(await count('field_job_custom_values'), 0);
  assert.equal((await b.act('job', { action: 'merge', job_id: jobB.id, merge_job_id: jobA.id })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'merge', job_id: jobA.id, merge_job_id: jobB.id })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'trash', job_id: jobA.id })).statusCode, 404);
  assert.equal((await b.act('trash', { action: 'restore', job_id: jobA2.id })).statusCode, 404);
  assert.equal((await b.act('trash', { action: 'purge', job_id: jobA2.id })).statusCode, 404);
  assert.equal((await b.act('job', { action: 'star', job_id: jobA.id, starred: 1 })).statusCode, 404);
  for (const [action, body] of [['update-label', { label_id: lbl.id, name: 'Taken' }], ['delete-label', { label_id: lbl.id }], ['update-group', { group_id: grp.id, name: 'Taken' }], ['delete-group', { group_id: grp.id }], ['update-job-template', { template_id: tpl.id, name: 'Taken' }], ['archive-job-template', { template_id: tpl.id }], ['update-field', { field_id: cf.id, name: 'Taken' }], ['archive-field', { field_id: cf.id }]]) {
    assert.equal((await b.act('organize', { action, ...body })).statusCode, 404, action);
  }
  assert.equal((await b.b.get(`/field/organize?format=json&project=${b.projectId}&tab=groups&group=${grp.id}`)).statusCode, 404);
  assert.equal((await b.b.get(`/field/organize?format=json&project=${b.projectId}&tab=templates&template=${tpl.id}`)).statusCode, 404);
  assert.equal((await b.b.get(`/field/board?format=json&project=${b.projectId}&group=${grp.id}`)).statusCode, 404);
  assert.equal((await one('SELECT name FROM field_job_labels WHERE id=?', [lbl.id])).name, 'Private');
  assert.ok(await one('SELECT id FROM field_jobs WHERE id=?', [jobA2.id]));
  // A second project in workspace A: same owner, still fenced by project.
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Brand 2', 'second.example'])).insertId;
  assert.equal((await a.b.get(`/field/organize?format=json&project=${p2}`)).json().extra.labels.length, 0);
  const jobP2 = (await a.b.post(`/field/board?format=json&project=${p2}`, { action: 'create', customer_name: 'Other Brand' })).json().result;
  assert.equal((await a.b.post(`/field/job?format=json&project=${p2}`, { action: 'set-labels', job_id: jobP2.id, label_ids: [lbl.id] })).statusCode, 404);
  assert.equal((await a.b.post(`/field/job?format=json&project=${p2}`, { action: 'merge', job_id: jobP2.id, merge_job_id: jobA.id })).statusCode, 404);
  assert.equal((await a.read('trash')).extra.jobs.length, 1);
});

test('the three pages are in the Jobs nav, render, and are read-only over REST/MCP (no write without run:true)', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('organize', { action: 'create-label', name: 'Insurance' });
  const job = await a.must('board', { action: 'create', customer_name: 'Dana Ross' });
  await a.must('job', { action: 'trash', job_id: job.id });
  const board = await a.html('board');
  for (const p of ['organize', 'map', 'trash']) assert.match(board, new RegExp(`href="/field/${p}`), `${p} linked from the Jobs nav`);
  const { toolList, runTool } = await import('../src/api/tools.js');
  for (const slug of ['organize', 'map', 'trash']) assert.ok(toolList().find(x => x.key === `field/${slug}`)?.handler, `field/${slug} registered`);
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [a.workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [a.userId]);
  const auth = { user, workspace: ws };
  const r = await runTool({ auth, toolkit: 'field', slug: 'organize', args: { project: a.projectId } });
  assert.equal(r.status, 200); assert.equal(r.body.extra.labels.length, 1); assert.equal(r.body.spend.run, false);
  const t = await runTool({ auth, toolkit: 'field', slug: 'trash', args: { project: a.projectId } });
  assert.equal(t.body.extra.jobs.length, 1);
  const m = await runTool({ auth, toolkit: 'field', slug: 'map', args: { project: a.projectId } });
  assert.equal(m.status, 200); assert.equal(m.body.extra.geocoding.enabled, false);
  const refused = await runTool({ auth, toolkit: 'field', slug: 'organize', args: { project: a.projectId, action: 'create-label', params: { name: 'Sneaky' } } });
  assert.equal(refused.status, 200);
  assert.equal(await count('field_job_labels'), 1, 'without run:true the API never writes');
  const purge = await runTool({ auth, toolkit: 'field', slug: 'trash', args: { project: a.projectId, action: 'purge', params: { job_id: job.id } } });
  assert.equal(purge.status, 200);
  assert.ok(await one('SELECT id FROM field_jobs WHERE id=?', [job.id]), 'a read-only API call cannot purge');
  // Existing field pages still render with the new columns in place.
  for (const p of ['profit', 'customers', 'checklists', 'timesheets', 'expenses']) await a.html(p);
});

test('Map page with a Google key: geocoding runs and the page shows the per-lookup cost note (owner sees the price)', async () => {
  const a = await tenant('geocost@example.com');
  await a.must('board', { action: 'create', customer_name: 'Dana Ross', address: '112 Main St, Richmond KY 40475' });
  const saved = { key: process.env.GOOGLE_MAPS_API_KEY, on: process.env.GEOCODE_ENABLED };
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ status: 'OK', results: [{ geometry: { location: { lat: 37.75, lng: -84.29 } } }] }) }; };
  process.env.GOOGLE_MAPS_API_KEY = 'test-key'; delete process.env.GEOCODE_ENABLED;
  try {
    assert.equal(org.geocodeProvider(), 'google'); assert.equal(org.geocodePrice(), 0.005);
    const html = await a.html('map');
    assert.equal(calls, 1, 'one Google lookup for the one unlocated job');
    assert.match(html, /id="geocoding-cost"/);
    assert.match(html, /Geocoder: Google Geocoding\. Each lookup is a paid Google call at \$0\.005/);
    assert.match(html, /this view made 1 lookup = \$0\.005/);
    assert.doesNotMatch(html, /address sent to Nominatim/, 'the stale Nominatim-only wording is gone');
    const map = await a.read('map');
    assert.equal(map.extra.provider, 'google'); assert.equal(map.extra.cost_per_lookup, 0.005);
    assert.match(map.source.name || JSON.stringify(map.source), /Google Geocoding/);
  } finally {
    globalThis.fetch = realFetch;
    if (saved.key === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = saved.key;
    if (saved.on === undefined) delete process.env.GEOCODE_ENABLED; else process.env.GEOCODE_ENABLED = saved.on;
  }
});
