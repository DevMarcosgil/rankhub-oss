// test/crm.pipelines-rebuild.test.js — CRM Pipelines Rebuild (2026-12-20, Marcos approved):
// 1) board stage totals/KPIs computed over ALL records, not the first 100-row page;
// 2) dashboard stage rows link to the board, zero rows/empty pipelines hidden by default with a Show empty toggle;
// 3) board: Pipeline admin reachable from the header, contact search over ALL contacts + inline create-contact from the board, Unassigned badge on cards;
// 4) ROS /ros/pipeline: tap-to-move posts the existing move, add deal / add person work, Admin entry links to Classic pipeline admin.
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, grantTestApps } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const crm = await import('../src/crm/store.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'o@example.com', password: 'longenough123', name: 'O', workspace: 'Roof Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects'); const u = await one('SELECT * FROM users');
  await grantTestApps(p.workspace_id, ['crm', 'field']);
  return { cookie, project: p, s: { workspaceId: p.workspace_id, projectId: p.id, userId: u.id } };
}
const get = (cookie, url) => browserRequest(app, { method: 'GET', url, headers: { cookie } });
const post = (cookie, url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie }, payload });

test('totals bug: stage totals and KPIs count all 105 deals, not the first 100', async () => {
  const { cookie, project, s } = await owner();
  const pipe = await crm.createPipeline(s, { name: 'Big Pipe' });
  const stages = await q('SELECT * FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position', [s.workspaceId, pipe.id]);
  const c = await crm.createContactTx(s, { name: 'Bulk Buyer' });
  const rows = [];
  const args = [];
  for (let i = 0; i < 105; i++) { rows.push('(?,?,?,?,?,?,?)'); args.push(s.workspaceId, s.projectId, c.id, stages[0].id, `Deal ${i}`, 10000, 'open'); }
  await q(`INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES ${rows.join(',')}`, args);
  const board = await crm.readPipeline(s, { pipeline_id: pipe.id });
  assert.equal(board.items.length, 100, 'page still holds 100 cards');
  const agg = (board.aggregates || []).filter(a => Number(a.stage_id) === Number(stages[0].id));
  assert.equal(agg.reduce((t, a) => t + Number(a.count), 0), 105, 'readPipeline aggregates cover every record');
  assert.equal(agg.reduce((t, a) => t + Number(a.cents), 0), 1050000);
  const res = await get(cookie, `/crm/opportunities?project=${project.id}&pipeline_id=${pipe.id}&format=json`);
  const vm = JSON.parse(res.body);
  assert.equal(vm.extra.stageTotals[stages[0].id].count, 105);
  assert.equal(vm.extra.stageTotals[stages[0].id].cents, 1050000);
  assert.ok(vm.kpis.some(k => k.label === 'Open value' && k.value === '$10,500.00'), `Open value KPI: ${JSON.stringify(vm.kpis)}`);
});

test('dashboard: stage rows link to the board; zero stages hidden until Show empty', async () => {
  const { cookie, project, s } = await owner();
  const pipe = await crm.createPipeline(s, { name: 'ZzEmptyPipe' });
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'Dash Person' });
  await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: board.stages[0].id, title: 'Dash deal', amount_cents: 12300 });
  const res = await get(cookie, `/crm/dashboard?project=${project.id}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, new RegExp(`(crm/opportunities\\?project=${project.id}&amp;pipeline_id=${board.pipeline_id}|ros/pipeline\\?pipeline=${board.pipeline_id})`), 'a stage row links to its pipeline board (Classic href, or its ROS twin when the page renders in the ROS shell)');
  assert.doesNotMatch(res.body, new RegExp(`(pipeline_id=${pipe.id}|pipeline=${pipe.id})[^"]*">ZzEmptyPipe`), 'empty pipeline has no stage rows by default (it still appears in the pipeline filter dropdown, which is a filter, not a report row)');
  assert.match(res.body, /Show empty/, 'toggle offered');
  const shown = await get(cookie, `/crm/dashboard?project=${project.id}&show_empty=1`);
  assert.match(shown.body, new RegExp(`(pipeline_id=${pipe.id}|pipeline=${pipe.id})[^"]*">ZzEmptyPipe`), 'Show empty reveals the empty pipeline stage rows');
  assert.ok(pipe.id > 0);
});

test('board: admin link in header, contact search finds beyond first 100, create-contact from board, Unassigned badge', async () => {
  const { cookie, project, s } = await owner();
  for (let i = 0; i < 105; i++) await crm.createContactTx(s, { name: `Filler ${String(i).padStart(3, '0')}` });
  const target = await crm.createContactTx(s, { name: 'ZzTarget Person' });
  const res = await get(cookie, `/crm/opportunities?project=${project.id}&format=json&contact_q=ZzTarget`);
  const vm = JSON.parse(res.body);
  assert.ok((vm.contactsSearch || []).some(c => Number(c.id) === Number(target.id)), 'search finds a contact past the first 100');
  const made = await post(cookie, `/crm/opportunities?project=${project.id}&action=create-contact`, { name: 'ZzMade On Board', phone: '859-555-0199' });
  assert.notEqual(made.statusCode, 500);
  const found = await crm.listContacts(s, { search: 'ZzMade On Board' });
  assert.equal(found.total, 1, 'contact created from the board exists');
  const board = await crm.readPipeline(s, {});
  await crm.createOpportunityTx(s, { contact_id: target.id, stage_id: board.stages[0].id, title: 'Badge deal', amount_cents: 5000 });
  const page = await get(cookie, `/crm/opportunities?project=${project.id}`);
  assert.match(page.body, /Unassigned/, 'unassigned card shows the badge');
  assert.match(page.body, /tab=pipelines/, 'Pipeline admin linked from the board');
  assert.match(page.body, /data-stage-drag|stage.*drag/i, 'stage reorder drag is wired on the pipelines tab');
  const admin = await get(cookie, `/crm/opportunities?project=${project.id}&tab=pipelines`);
  assert.match(admin.body, /data-stage-item/, 'stage rows are drag items in admin');
});

test('ROS pipeline: move, add deal, add person, admin entry', async () => {
  const { cookie, project, s } = await owner();
  const board = await crm.readPipeline(s, {});
  const c = await crm.createContactTx(s, { name: 'Ros Person' });
  const deal = await crm.createOpportunityTx(s, { contact_id: c.id, stage_id: board.stages[0].id, title: 'Ros deal', amount_cents: 7000 });
  const page = await get(cookie, `/ros/pipeline?project=${project.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Ros deal/);
  assert.match(page.body, /\/crm\/opportunities\?project=\d+&amp;pipeline_id=\d+&amp;tab=pipelines/, 'Admin entry links to Classic pipeline admin');
  assert.match(page.body, /\/ros\/pipeline\/move/, 'move form posts to the ROS move route');
  const mv = await post(cookie, `/ros/pipeline/move?project=${project.id}`, { project: String(project.id), opportunity_id: String(deal.id), stage_id: String(board.stages[1].id), expected_stage_id: String(board.stages[0].id) });
  assert.ok([200, 303].includes(mv.statusCode), `move status ${mv.statusCode}: ${mv.body.slice(0, 200)}`);
  const after1 = await one('SELECT stage_id FROM crm_opportunities WHERE id=?', [deal.id]);
  assert.equal(Number(after1.stage_id), Number(board.stages[1].id), 'deal moved and persisted');
  const np = await post(cookie, `/ros/pipeline/add-person?project=${project.id}`, { project: String(project.id), name: 'Ros New Person', phone: '859-555-0111' });
  assert.ok([200, 303].includes(np.statusCode), `add-person status ${np.statusCode}`);
  const person = await crm.listContacts(s, { search: 'Ros New Person' });
  assert.equal(person.total, 1);
  const nd = await post(cookie, `/ros/pipeline/add-deal?project=${project.id}`, { project: String(project.id), contact_id: String(person.items[0].id), stage_id: String(board.stages[0].id), title: 'Ros added deal', amount: '42.00' });
  assert.ok([200, 303].includes(nd.statusCode), `add-deal status ${nd.statusCode}`);
  const deals = await q('SELECT * FROM crm_opportunities WHERE workspace_id=? AND title=?', [s.workspaceId, 'Ros added deal']);
  assert.equal(deals.length, 1);
  assert.equal(Number(deals[0].amount_cents), 4200);
});
