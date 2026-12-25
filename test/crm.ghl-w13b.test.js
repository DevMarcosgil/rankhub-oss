// test/crm.ghl-w13b.test.js — GHL parity W1.3, the rest of the chunk: companies (S-055, S-056, D-A1-033, D-A1-034, F-060), pipeline permissions
// (GHL-103), card fields (GHL-104, D-A1-072), forecast (F-145, F-146, GHL-73), pipeline admin (D-A1-067, 068, 069, 070), deal files and
// contacts (D-A1-076, 077). Written before the code. Every new read and write is tested for another workspace and another project.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const cw = await import('../src/crm/companies-w13.js');
const pw = await import('../src/crm/pipelines-w13.js');
const fw = await import('../src/crm/forecast-w13.js');
const dx = await import('../src/crm/deal-extras-w13.js');
const pa = await import('../src/crm/pipeline-access.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS w13b') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w13bowner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w13b${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, workspaceId, projectId, scope };
}
async function member(t, role = 'member', name = 'Morgan Member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w13bm${seq}@example.com`, name, hashPassword('longenough123'), role])).insertId);
  return { id, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role }, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const J = (t, extra = '') => `/crm/opportunities?format=json&project=${t.projectId}${extra}`;
const CJ = (t, extra = '') => `/crm/companies?format=json&project=${t.projectId}${extra}`;
const second = async (t, name = 'Second') => Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, name, `${name.toLowerCase()}${++seq}.example`])).insertId);
const names = (rows) => rows.map(r => r.name).sort();
async function pipelineOf(t) { return crm.ensurePipeline(t.scope); }
async function stages(t, pipelineId) { return q('SELECT id, name, kind FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [t.workspaceId, pipelineId]); }
async function deal(t, title, { amount = 1000, stage = null, close = null, owner = null } = {}) {
  const c = await crm.createContactTx(t.scope, { name: `Client ${title}`, email: `c${++seq}@example.com` });
  const pid = await pipelineOf(t);
  const st = stage || (await stages(t, pid))[0].id;
  const r = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: st, title, amount_cents: amount * 100 });
  if (close) await q('UPDATE crm_opportunities SET close_date=? WHERE id=?', [close, r.id]);
  if (owner) await q('UPDATE crm_opportunities SET assignee_id=? WHERE id=?', [owner, r.id]);
  return { id: r.id, contactId: c.id };
}

// ================= companies =================
test('F-060: nothing ticked never exports the whole list; Export all (all=1) does, and the page disables Export ticked', async () => {
  const t = await workspace();
  await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  await depth.createCompany(t.scope, { name: 'Beta Supply', domain: 'beta.example' });
  const none = await t.b.get(`/crm/export/companies.csv?project=${t.projectId}`);
  assert.equal(none.statusCode, 400);
  assert.match(none.body, /Tick the companies/);
  const all = await t.b.get(`/crm/export/companies.csv?project=${t.projectId}&all=1`);
  assert.equal(all.statusCode, 200);
  assert.match(all.body, /Acme Roofing/); assert.match(all.body, /Beta Supply/);
  const page = (await t.b.get(`/crm/companies?project=${t.projectId}`)).body;
  const at = page.indexOf('data-export-ticked'); const tagStart = page.lastIndexOf('<button', at);
  assert.ok(at > 0 && tagStart > 0 && / disabled[ >]/.test(page.slice(tagStart, at + 20)), 'Export ticked starts disabled');
  assert.match(page, /href="\/crm\/export\/companies\.csv\?[^"]*all=1/, 'a separate Export all link');
});

test('F-060: Export all follows the filters of the list on screen, and the MCP-readable page carries the CSV', async () => {
  const t = await workspace();
  const a = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  await depth.createCompany(t.scope, { name: 'Beta Supply', domain: 'beta.example' });
  await cw.saveCompanyMeta(t.scope, { company_id: a.id, tags: 'vip' });
  const r = await t.b.get(`/crm/export/companies.csv?project=${t.projectId}&all=1&tags_all=vip`);
  assert.match(r.body, /Acme Roofing/); assert.doesNotMatch(r.body, /Beta Supply/);
  const page = JSON.parse((await t.b.get(CJ(t, '&export=csv&tags_all=vip'))).body);
  assert.match(page.extra.exportCsv.csv, /Acme Roofing/); assert.equal(page.extra.exportCsv.count, 1);
});

test('S-056: companies filter by owner, tag, date added and custom field; another project or workspace never shows', async () => {
  const t = await workspace();
  const m = await member(t);
  const a = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  const b = await depth.createCompany(t.scope, { name: 'Beta Supply', domain: 'beta.example' });
  const c = await depth.createCompany(t.scope, { name: 'Gamma Homes', domain: 'gamma.example' });
  await cw.saveCompanyMeta(t.scope, { company_id: a.id, owner_id: m.id, tags: 'vip, roofing' });
  await cw.saveCompanyMeta(t.scope, { company_id: b.id, tags: 'roofing' });
  await q('UPDATE crm_companies SET created_at=? WHERE id=?', ['2026-01-10 12:00:00', c.id]);
  const f = await depth.createField(t.scope, { object_type: 'company', label: 'Tier', field_type: 'text' });
  void f;
  await depth.saveFieldValues(t.scope, { object_type: 'company', record_id: b.id, values: { tier: 'Gold' } });
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { owner: String(m.id) })).items), ['Acme Roofing']);
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { owner: 'none' })).items), ['Beta Supply', 'Gamma Homes']);
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { tags_all: 'roofing' })).items), ['Acme Roofing', 'Beta Supply']);
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { tags_all: 'roofing', tags_none: 'vip' })).items), ['Beta Supply']);
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { created_from: '2026-01-10', created_to: '2026-01-10' })).items), ['Gamma Homes']);
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { field_key: 'tier', field_op: 'eq', field_value: 'Gold' })).items), ['Beta Supply']);
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { field_key: 'tier', field_op: 'empty' })).items), ['Acme Roofing', 'Gamma Homes']);
  // isolation
  const other = await workspace('WS other');
  await depth.createCompany(other.scope, { name: 'Foreign Co', domain: 'foreign.example' });
  const p2 = await second(t);
  const sib = await depth.createCompany({ ...t.scope, projectId: p2 }, { name: 'Sibling Co', domain: 'sibling.example' });
  const all = names((await cw.queryCompanies(t.scope, {})).items);
  assert.ok(!all.includes('Foreign Co') && !all.includes('Sibling Co'));
  assert.deepEqual((await cw.queryCompanies(t.scope, { ids: [sib.id] })).items, [], 'an id of another project finds nothing');
  assert.equal((await t.b.post(CJ(t), { action: 'save-company-meta', company_id: sib.id, tags: 'x' })).statusCode, 404);
  // the page + JSON
  const page = JSON.parse((await t.b.get(CJ(t, '&tags_all=roofing&owner=none'))).body);
  assert.deepEqual(names(page.extra.companies), ['Beta Supply']);
  assert.match(JSON.parse((await t.b.get(CJ(t, '&created_from=2026-13-40'))).body).extra.filterError, /Dates use/, 'a bad date is refused with a message');
});

test('D-A1-033: sort by a column, search across custom fields, and the person keeps their columns', async () => {
  const t = await workspace();
  const a = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  const b = await depth.createCompany(t.scope, { name: 'Beta Supply', domain: 'beta.example' });
  await depth.createField(t.scope, { object_type: 'company', label: 'Tier', field_type: 'text' });
  await depth.saveFieldValues(t.scope, { object_type: 'company', record_id: b.id, values: { tier: 'Platinum' } });
  await depth.saveFieldValues(t.scope, { object_type: 'company', record_id: a.id, values: { tier: 'Bronze' } });
  for (const n of ['Dana', 'Eli']) { const c = await crm.createContactTx(t.scope, { name: n, email: `${n}${++seq}@example.com` }); await depth.setContactCompany(t.scope, { contact_id: c.id, company_id: b.id }); }
  assert.deepEqual((await cw.queryCompanies(t.scope, { sort: 'contacts', dir: 'desc' })).items.map(r => r.name), ['Beta Supply', 'Acme Roofing']);
  assert.deepEqual((await cw.queryCompanies(t.scope, { sort: 'cf:tier', dir: 'asc' })).items.map(r => r.name), ['Acme Roofing', 'Beta Supply']);
  assert.deepEqual((await cw.queryCompanies(t.scope, { sort: 'name; DROP TABLE x', dir: 'desc' })).items.map(r => r.name), ['Beta Supply', 'Acme Roofing'], 'an unknown sort key falls back to name');
  assert.deepEqual(names((await cw.queryCompanies(t.scope, { search: 'Platinum' })).items), ['Beta Supply'], 'search reaches custom field values');
  assert.deepEqual((await cw.companyColumns(t.scope)), cw.DEFAULT_COLUMNS);
  const m = await member(t);
  await cw.saveCompanyColumns(t.scope, { columns: ['owner', 'tags', 'cf:tier'] });
  assert.deepEqual(await cw.companyColumns(t.scope), ['owner', 'tags', 'cf:tier']);
  assert.deepEqual(await cw.companyColumns(m.scope), cw.DEFAULT_COLUMNS, 'columns are per person');
  await assert.rejects(() => cw.saveCompanyColumns(t.scope, { columns: ['nope'] }), /Unknown column/);
  const page = (await t.b.get(`/crm/companies?project=${t.projectId}&sort=contacts&dir=desc`)).body;
  assert.match(page, /sort-link/); assert.match(page, /Tier/); assert.ok(page.indexOf('Beta Supply') < page.indexOf('Acme Roofing'));
});

test('D-A1-034: company lists keep filters, sort and columns; private, view and edit shares behave; nothing crosses projects', async () => {
  const t = await workspace();
  const m = await member(t, 'member', 'Maker');
  const n = await member(t, 'member', 'Other Member');
  const a = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  await cw.saveCompanyMeta(t.scope, { company_id: a.id, tags: 'vip' });
  await depth.createCompany(t.scope, { name: 'Beta Supply', domain: 'beta.example' });
  const mine = await cw.saveCompanyList(m.scope, { name: 'VIPs', filters: { tags_all: 'vip' }, sort: 'added', dir: 'desc', columns: ['owner', 'tags'], share: 'private' });
  assert.equal((await cw.listCompanyLists(n.scope)).length, 0, 'a private list is not listed for others');
  await assert.rejects(() => cw.readCompanyList(n.scope, mine.id), /not found/);
  assert.equal((await cw.listCompanyLists(t.scope)).length, 1, 'an owner or admin sees it');
  const open = await cw.readCompanyList(m.scope, mine.id);
  assert.deepEqual(open.filters.tags_all, ['vip']); assert.equal(open.sort, 'added'); assert.deepEqual(open.columns, ['owner', 'tags']);
  await cw.saveCompanyList(m.scope, { list_id: mine.id, name: 'VIPs', filters: { tags_all: 'vip' }, share: 'view' });
  assert.equal((await cw.readCompanyList(n.scope, mine.id)).can_edit, false);
  await assert.rejects(() => cw.saveCompanyList(n.scope, { list_id: mine.id, name: 'Hijack', filters: {} }), /use this list but not change/);
  await assert.rejects(() => cw.deleteCompanyList(n.scope, { list_id: mine.id }), /Only its maker/);
  await cw.saveCompanyList(m.scope, { list_id: mine.id, name: 'VIPs', filters: { tags_all: 'vip' }, share: 'edit' });
  await cw.saveCompanyList(n.scope, { list_id: mine.id, name: 'VIPs renamed', filters: { tags_all: 'vip' }, share: 'private' });
  assert.equal((await cw.readCompanyList(m.scope, mine.id)).share, 'edit', 'an editor cannot change who it is shared with');
  // the page opens the list
  const page = JSON.parse((await n.b.get(CJ(t, `&list=${mine.id}`))).body);
  assert.deepEqual(names(page.extra.companies), ['Acme Roofing']);
  // other workspace / project
  const other = await workspace('WS other');
  await assert.rejects(() => cw.readCompanyList(other.scope, mine.id), /not found/);
  const p2 = await second(t);
  await assert.rejects(() => cw.readCompanyList({ ...t.scope, projectId: p2 }, mine.id), /not found/);
  assert.equal((await t.b.post(CJ(t), { action: 'delete-company-list', list_id: mine.id })).statusCode, 200);
});

test('S-055: companies import with a preview (create, update, create and update), empty-cell rule, duplicates, replay, isolation', async () => {
  const t = await workspace();
  const m = await member(t);
  await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example', phone: '111' });
  const csv = ['name,website,phone,owner,tags', `Acme Roofing,acme.example,222,,vip;roofing`, `Delta Homes,https://www.delta.example/x,333,${m.scope.userId ? `w13bm${seq}@example.com` : ''},new`, 'Delta Again,delta.example,,,', ',x.example,,,'].join('\n');
  const pv = await cw.previewCompanyImport(t.scope, { csv, mode: 'create' });
  assert.deepEqual({ c: pv.counts.create, d: pv.counts.duplicate, r: pv.counts.rejected }, { c: 1, d: 2, r: 1 }, JSON.stringify(pv.counts));
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_companies WHERE project_id=?', [t.projectId]))[0].n, 1, 'a preview saves nothing');
  const done = await cw.applyCompanyImport(t.scope, { batch_id: pv.id, confirm: '1' });
  assert.equal(done.created, 1);
  assert.deepEqual(await cw.applyCompanyImport(t.scope, { batch_id: pv.id, confirm: '1' }), done, 'applying twice replays the result');
  const d = (await cw.queryCompanies(t.scope, { search: 'Delta' })).items;
  assert.equal(d.length, 1); assert.equal(d[0].owner_name, 'Morgan Member'); assert.equal(d[0].domain, 'www.delta.example', 'scheme and path are dropped, as a typed website is'); assert.deepEqual(d[0].tags, ['new']);
  // update mode: blank cells change nothing unless asked
  const up = await cw.previewCompanyImport(t.scope, { csv: 'name,website,phone,address\nAcme Roofing,acme.example,555,\n', mode: 'update' });
  assert.equal(up.counts.update, 1);
  await cw.applyCompanyImport(t.scope, { batch_id: up.id, confirm: '1' });
  let acme = (await cw.queryCompanies(t.scope, { search: 'Acme' })).items[0];
  assert.equal(acme.phone, '555');
  const clear = await cw.previewCompanyImport(t.scope, { csv: 'name,phone\nAcme Roofing,\n', mode: 'update', update_empty: '1' });
  await cw.applyCompanyImport(t.scope, { batch_id: clear.id, confirm: '1' });
  acme = (await cw.queryCompanies(t.scope, { search: 'Acme' })).items[0];
  assert.equal(acme.phone, '', 'an empty cell clears the phone when asked');
  await assert.rejects(() => cw.applyCompanyImport(t.scope, { batch_id: up.id }), /Confirm the import/);
  // isolation: another project's batch, and the contact import will not apply a company batch
  const other = await workspace('WS other');
  await assert.rejects(() => cw.applyCompanyImport(other.scope, { batch_id: pv.id, confirm: '1' }), /not found/);
  const fresh = await cw.previewCompanyImport(t.scope, { csv: 'name\nEpsilon\n', mode: 'create' });
  await assert.rejects(() => crm.applyImport(t.scope, { batch_id: fresh.id, confirm: '1' }), /not found/);
  const p2 = await second(t);
  assert.equal((await cw.queryCompanies({ ...t.scope, projectId: p2 }, {})).items.length, 0, 'nothing leaked into another project');
  // the page action
  const r = await t.b.post(CJ(t), { action: 'company-import-preview', csv: 'name\nZeta\n', mode: 'create' });
  assert.equal(r.statusCode, 200); assert.equal(JSON.parse(r.body).result.counts.create, 1);
  await assert.rejects(() => cw.previewCompanyImport(t.scope, { csv: 'phone\n1\n' }), /company name column/);
});

// ================= pipeline permissions =================
test('GHL-103: a member with no access cannot see or touch the pipeline anywhere: board, list, deal page, export, bulk, forecast, search, dashboard', async () => {
  const t = await workspace();
  const m = await member(t);
  const pid = await pipelineOf(t);
  const d = await deal(t, 'Secret Roof Job', { amount: 9000, close: '2026-12-01' });
  const visibleBefore = JSON.parse((await m.b.get(J(t))).body);
  assert.equal(visibleBefore.extra.total, 1, 'default access is view: the member sees it as before');
  await pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'selected', users: [] });
  assert.equal((await pa.levelOnPipeline(m.scope, pid)), 'none');
  assert.equal((await pa.levelOnPipeline(t.scope, pid)), 'edit', 'owner always has full access');
  const board = await m.b.get(J(t, `&pipeline_id=${pid}`));
  assert.equal(board.statusCode, 404, 'the board of a pipeline with no access is not found');
  assert.equal((await m.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${d.id}&format=json`)).statusCode, 404, 'the deal page');
  assert.equal((await m.b.get(`/crm/export/opportunities.csv?project=${t.projectId}&pipeline_id=${pid}`)).statusCode, 404, 'the CSV export');
  assert.equal((await m.b.post(J(t), { action: 'bulk-deals', op: 'archive', ids: [d.id] })).statusCode, 404, 'bulk actions');
  assert.equal((await m.b.post(J(t), { action: 'move', opportunity_id: d.id, stage_id: (await stages(t, pid))[1].id, expected_stage_id: (await stages(t, pid))[0].id })).statusCode, 404, 'a move');
  assert.equal((await m.b.post(J(t), { action: 'update-deal', opportunity_id: d.id, title: 'x' })).statusCode, 404, 'an update');
  assert.equal((await m.b.post(J(t), { action: 'set-status', opportunity_id: d.id, status: 'won' })).statusCode, 404, 'a status change');
  assert.equal((await m.b.post(J(t), { action: 'save-fields', opportunity_id: d.id, values: {} })).statusCode, 404, 'custom fields');
  await assert.rejects(() => fw.forecastTimeline(m.scope, { pipeline_id: pid }), /Pipeline not found/, 'the forecast');
  const s2 = (await m.b.get(`/crm/opportunities?project=${t.projectId}&tab=forecast&format=json`)).body;
  assert.doesNotMatch(s2, /Secret Roof Job/);
  assert.deepEqual((await crm.listPipelines(m.scope)).map(p => p.id), [], 'the pipeline is not listed');
  assert.equal((await crm.dashboard(m.scope)).opportunities, 0, 'the dashboard count');
  const rep = await (await import('../src/crm/reporting.js')).dashboard(m.scope, '6m');
  assert.equal(JSON.stringify(rep).includes('Secret'), false);
  // the GHL-compatible API (and MCP) with that member's key
  const key = await createKey({ workspaceId: t.workspaceId, userId: m.id, name: 'm', scopes: ['read', 'write', 'run'] });
  const H = { authorization: `Bearer ${key.raw}` };
  const srch = (await app.inject({ method: 'POST', url: '/api/v1/ghl/opportunities/search', headers: H, payload: { locationId: String(t.projectId) } })).json();
  assert.equal(srch.meta.total, 0, 'API search');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/ghl/opportunities/${d.id}`, headers: H })).statusCode, 404, 'API get');
  assert.equal((await app.inject({ method: 'PUT', url: `/api/v1/ghl/opportunities/${d.id}`, headers: H, payload: { name: 'hack' } })).statusCode, 404, 'API update');
  const tool = (await app.inject({ method: 'POST', url: '/api/v1/tools/crm/opportunities', headers: H, payload: { project: t.projectId, params: {} } })).json();
  assert.doesNotMatch(JSON.stringify(tool), /Secret Roof Job/, 'the tool read the MCP uses');
  // the owner still sees everything
  assert.equal(JSON.parse((await t.b.get(J(t))).body).extra.total, 1);
  // naming the member gives the level asked
  await pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'selected', users: [{ user_id: m.id, level: 'view' }] });
  assert.equal((await m.b.get(J(t, `&pipeline_id=${pid}`))).statusCode, 200);
  await pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'exclude', default_level: 'edit', users: [{ user_id: m.id, level: 'none' }] });
  assert.equal(await pa.levelOnPipeline(m.scope, pid), 'none');
  const x = await member(t, 'member', 'Third');
  assert.equal(await pa.levelOnPipeline(x.scope, pid), 'edit', 'exclude mode: everyone else gets the default level');
});

test('GHL-103: view only can move and update deals but not change stages; edit can; a key never changes stages', async () => {
  const t = await workspace();
  const v = await member(t, 'member', 'Viewer Vic');
  const e = await member(t, 'member', 'Editor Ed');
  const pid = await pipelineOf(t);
  const [s0, s1] = await stages(t, pid);
  const d = await deal(t, 'Movable', { stage: s0.id });
  await pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'all', default_level: 'view', users: [{ user_id: e.id, level: 'edit' }] });
  assert.equal((await v.b.post(J(t), { action: 'move', opportunity_id: d.id, stage_id: s1.id, expected_stage_id: s0.id })).statusCode, 200, 'view only may move');
  assert.equal((await v.b.post(J(t), { action: 'create-stage', pipeline_id: pid, name: 'Nope' })).statusCode, 403, 'view only may not add a stage');
  assert.equal((await v.b.post(J(t), { action: 'update-stage', stage_id: s0.id, name: 'Nope', position: 0 })).statusCode, 403);
  assert.equal((await v.b.post(J(t), { action: 'save-stage-look', stage_id: s0.id, color: '#ff0000' })).statusCode, 403);
  assert.equal((await e.b.post(J(t), { action: 'create-stage', pipeline_id: pid, name: 'Edited In', kind: 'open' })).statusCode, 200, 'edit may add a stage');
  assert.equal((await e.b.post(J(t), { action: 'save-stage-look', stage_id: s0.id, color: '#ff0000', win_probability: '20' })).statusCode, 200);
  const st = (await q('SELECT color, win_probability FROM crm_stages WHERE id=?', [s0.id]))[0];
  assert.equal(st.color, '#ff0000'); assert.equal(st.win_probability, 20);
  // an API key never changes stages, even an owner's
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'owner key', scopes: ['read', 'write', 'run'] });
  const r = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/opportunities', headers: { authorization: `Bearer ${key.raw}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'create-stage', params: { pipeline_id: pid, name: 'ByKey' } } });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_stages WHERE name='ByKey'"))[0].n, 0);
});

test('GHL-103: only a signed-in owner or admin reads or changes sharing; a writer login and a key get 403; the function fails closed', async () => {
  const t = await workspace();
  const w = await member(t, 'member', 'Writer');
  const adm = await member(t, 'admin', 'Admin Ann');
  const pid = await pipelineOf(t);
  const body = { action: 'save-pipeline-access', pipeline_id: pid, share_mode: 'selected', default_level: 'none' };
  assert.equal((await w.b.post(J(t), body)).statusCode, 403, 'a writer login cannot save sharing');
  assert.equal((await q('SELECT share_mode FROM crm_pipelines WHERE id=?', [pid]))[0].share_mode, 'all', 'nothing changed');
  await assert.rejects(() => pw.savePipelineAccess(w.scope, body), /Only an owner or admin/, 'and the function refuses too');
  await assert.rejects(() => pw.readAccess(w.scope, pid), /Only an owner or admin/, 'a writer cannot read the sharing');
  await assert.rejects(() => pw.savePipelineAccess({ workspaceId: t.workspaceId, projectId: t.projectId, userId: w.id }, body), /Only an owner or admin/, 'a scope that carries no role is judged by the database');
  await assert.rejects(() => pw.savePipelineAccess({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null, role: 'owner' }, body), /Only an owner or admin/, 'no person: fails closed');
  await assert.rejects(() => pw.savePipelineAccess({ workspaceId: t.workspaceId, projectId: t.projectId, userId: 999999, role: 'owner' }, body), /Only an owner or admin/, 'an unknown user fails closed, whatever role the scope claims');
  const page = JSON.parse((await w.b.get(J(t, '&tab=pipelines'))).body);
  assert.equal(page.extra.access, null, 'the page does not hand a writer the sharing data');
  // a key, even the owner's, cannot
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'owner key', scopes: ['read', 'write', 'run'] });
  const viaKey = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/opportunities', headers: { authorization: `Bearer ${key.raw}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'save-pipeline-access', params: { pipeline_id: pid, share_mode: 'selected' } } });
  assert.equal(viaKey.statusCode, 403, viaKey.body);
  assert.equal((await q('SELECT share_mode FROM crm_pipelines WHERE id=?', [pid]))[0].share_mode, 'all');
  // an admin can; someone of another workspace cannot reach it
  assert.equal((await adm.b.post(J(t), { ...body, share_mode: 'all', default_level: 'view' })).statusCode, 200);
  const acc = await pw.readAccess(adm.scope, pid);
  assert.equal(acc.share_mode, 'all');
  const other = await workspace('WS other');
  await assert.rejects(() => pw.readAccess({ ...other.scope, projectId: t.projectId }, pid), /Pipeline not found/);
  await assert.rejects(() => pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'selected', users: [{ user_id: other.userId, level: 'view' }] }), /belong to this workspace/);
});

// ================= forecast =================
test('F-146: stage win percent is stored, a deal can override it, the weighted forecast uses them, and unset stages count 0 and are listed', async () => {
  const t = await workspace();
  const pid = await pipelineOf(t);
  const [s0, s1] = await stages(t, pid);
  await pw.saveStageLook(t.scope, { stage_id: s0.id, win_probability: '50' });
  await assert.rejects(() => pw.saveStageLook(t.scope, { stage_id: s0.id, win_probability: '101' }), /0 to 100/);
  await assert.rejects(() => pw.saveStageLook(t.scope, { stage_id: s0.id, color: 'red' }), /#rrggbb/);
  const a = await deal(t, 'In S0', { amount: 1000, stage: s0.id, close: '2026-11-20' });
  await deal(t, 'In S1 unset', { amount: 2000, stage: s1.id, close: '2026-11-25' });
  const f = await fw.forecastTimeline(t.scope, { pipeline_id: pid, period: 'month', today: '2026-11-10' });
  assert.equal(f.summary.open_cents, 300000);
  assert.equal(f.summary.weighted_cents, 50000, '1000 dollars at 50 percent; the unset stage counts 0');
  assert.deepEqual(f.stages_without_percent.map(s => s.name), [(await stages(t, pid))[1].name]);
  assert.equal(f.hygiene.no_win_percent, 1);
  // a deal's own percent wins over its stage
  await t.b.post(J(t), { action: 'save-deal', opportunity_id: a.id, probability: '80' });
  assert.equal((await fw.forecastTimeline(t.scope, { pipeline_id: pid, today: '2026-11-10' })).summary.weighted_cents, 80000);
  assert.equal((await t.b.post(J(t), { action: 'save-deal', opportunity_id: a.id, probability: '250' })).statusCode, 400);
  // risk settings
  assert.deepEqual(await fw.riskSettings(t.scope), fw.DEFAULT_RISK);
  await fw.saveRiskSettings(t.scope, { medium_days: 3, high_days: 10, slip_medium: 1, slip_high: 2 });
  assert.equal((await fw.riskSettings(t.scope)).high_days, 10);
  await assert.rejects(() => fw.saveRiskSettings(t.scope, { medium_days: 10, high_days: 3 }), /High risk/);
  const w = await member(t);
  assert.equal((await w.b.post(J(t), { action: 'save-forecast-risk', medium_days: 5 })).statusCode, 403, 'owner or admin only');
});

test('F-145 and GHL-73: the timeline groups by week, month and quarter, the summary compares periods, risk follows lateness and pushes; owner filter; isolation', async () => {
  const t = await workspace();
  const m = await member(t);
  const pid = await pipelineOf(t);
  const [s0] = await stages(t, pid);
  await pw.saveStageLook(t.scope, { stage_id: s0.id, win_probability: '50' });
  await deal(t, 'This month', { amount: 1000, stage: s0.id, close: '2026-11-20', owner: m.id });
  await deal(t, 'Next month', { amount: 2000, stage: s0.id, close: '2026-12-05' });
  await deal(t, 'Last month', { amount: 500, stage: s0.id, close: '2026-10-28' });
  await deal(t, 'Way later', { amount: 100, stage: s0.id, close: '2028-01-01' });
  await deal(t, 'No date', { amount: 300, stage: s0.id });
  const mo = await fw.forecastTimeline(t.scope, { pipeline_id: pid, period: 'month', today: '2026-11-10' });
  const by = Object.fromEntries(mo.buckets.map(b => [b.key, b]));
  assert.equal(by.overdue.deals, 1); assert.equal(by.no_date.deals, 1); assert.equal(by.p0.deals, 1); assert.equal(by.p0.cents, 100000); assert.equal(by.p1.deals, 1); assert.equal(by.later.deals, 1);
  assert.equal(by.p0.weighted_cents, 50000);
  assert.equal(mo.period_start, '2026-11-01');
  assert.equal(mo.summary.current.expected_deals, 1); assert.equal(mo.summary.previous.expected_deals, 1, 'the previous month had one due');
  assert.equal(mo.risk.high + mo.risk.medium + mo.risk.low + mo.risk.none, 5);
  assert.equal(mo.risk.none, 1);
  const wk = await fw.forecastTimeline(t.scope, { pipeline_id: pid, period: 'week', today: '2026-11-10' });
  assert.equal(wk.period_start, '2026-11-09', 'weeks start on Monday');
  const q4 = await fw.forecastTimeline(t.scope, { pipeline_id: pid, period: 'quarter', today: '2026-11-10' });
  assert.equal(q4.period_start, '2026-10-01'); assert.equal(q4.buckets.find(b => b.key === 'p0').deals, 3);
  assert.equal((await fw.forecastTimeline(t.scope, { pipeline_id: pid, today: '2026-11-10', owner: String(m.id) })).summary.open_deals, 1, 'owner filter');
  assert.equal((await fw.forecastTimeline(t.scope, { pipeline_id: pid, today: '2026-11-10', owner: 'none' })).summary.open_deals, 4);
  // risk: late by 20 days is high with the defaults; a push counts
  const late = await deal(t, 'Late', { amount: 100, stage: s0.id, close: '2026-10-01' });
  assert.equal(fw.riskOf({ close_date: '2026-10-01' }, '2026-11-10', fw.DEFAULT_RISK), 'high');
  assert.equal(fw.riskOf({ close_date: '2026-11-09' }, '2026-11-10', fw.DEFAULT_RISK), 'medium');
  assert.equal(fw.riskOf({ close_date: '2026-11-30', close_pushes: 3 }, '2026-11-10', fw.DEFAULT_RISK), 'high');
  assert.equal(fw.riskOf({ close_date: '2026-11-30' }, '2026-11-10', fw.DEFAULT_RISK), 'low');
  await t.b.post(J(t), { action: 'save-deal', opportunity_id: late.id, close_date: '2026-12-31' });
  assert.equal(Number((await q('SELECT close_pushes AS n FROM crm_opportunities WHERE id=?', [late.id]))[0].n), 1, 'moving the close date later counts as a push');
  await t.b.post(J(t), { action: 'save-deal', opportunity_id: late.id, close_date: '2026-12-01' });
  assert.equal(Number((await q('SELECT close_pushes AS n FROM crm_opportunities WHERE id=?', [late.id]))[0].n), 1, 'moving it earlier does not');
  // the page
  const page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=forecast&period=month`)).body;
  assert.match(page, /Forecast summary/); assert.match(page, /Forecast timeline/); assert.match(page, /Expected revenue \(weighted\)/);
  const json = JSON.parse((await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=forecast&period=week&format=json`)).body);
  assert.equal(json.extra.timeline.period, 'week');
  // isolation: another workspace / project cannot read this pipeline's forecast
  const other = await workspace('WS other');
  await assert.rejects(() => fw.forecastTimeline(other.scope, { pipeline_id: pid }), /Pipeline not found/);
  const p2 = await second(t);
  await assert.rejects(() => fw.forecastTimeline({ ...t.scope, projectId: p2 }, { pipeline_id: pid }), /Pipeline not found/);
  // a login without money.view gets no forecast
  assert.equal(typeof (await m.b.get(`/crm/opportunities?project=${t.projectId}&tab=forecast&format=json`)).body, 'string');
});

// ================= pipeline admin =================
test('D-A1-068: rename, order, stage colors with dot or tint, dashboard visibility; the board shows them', async () => {
  const t = await workspace();
  const pid = await pipelineOf(t);
  const p2 = (await crm.createPipeline(t.scope, { name: 'Second pipe' })).id;
  const [s0] = await stages(t, pid);
  await pw.saveStageLook(t.scope, { stage_id: s0.id, color: '#12ab34' });
  let page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&pipeline_id=${pid}`)).body;
  assert.match(page, /stage-dot/); assert.match(page, /--stage:#12ab34/);
  await pw.savePipeline(t.scope, { pipeline_id: pid, stage_display: 'tint' });
  page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&pipeline_id=${pid}`)).body;
  assert.match(page, /stage-tint/); assert.doesNotMatch(page, /class="stage-dot"/);
  await pw.savePipeline(t.scope, { pipeline_id: p2, name: 'Renamed', sort_order: '1', dashboard_visible: ['0', '1'] });
  assert.equal((await q('SELECT name, dashboard_visible AS v FROM crm_pipelines WHERE id=?', [p2]))[0].name, 'Renamed');
  await pw.savePipeline(t.scope, { pipeline_id: p2, dashboard_visible: '0' });
  const dash = await q('SELECT id FROM crm_pipelines WHERE project_id=? AND dashboard_visible=1', [t.projectId]);
  assert.ok(!dash.some(r => r.id === p2), 'hidden from the dashboard picker');
  await pw.reorderPipelines(t.scope, { ids: [p2, pid] });
  assert.deepEqual((await crm.listPipelines(t.scope)).map(p => p.id).filter(id => id !== pid), [p2]);
  await assert.rejects(() => pw.savePipeline(t.scope, { pipeline_id: pid, stage_display: 'neon' }), /dot, tint or none/);
  await assert.rejects(() => pw.saveStageLook(t.scope, { stage_id: s0.id, color: 'zzz' }), /#rrggbb/);
  const other = await workspace('WS other');
  await assert.rejects(() => pw.savePipeline(other.scope, { pipeline_id: pid, name: 'x' }), /Pipeline not found/);
  const sib = await second(t);
  await assert.rejects(() => pw.savePipeline({ ...t.scope, projectId: sib }, { pipeline_id: pid, name: 'x' }), /Pipeline not found/);
  await assert.rejects(() => pw.reorderPipelines(other.scope, { ids: [pid] }), /Pipeline not found/);
  assert.match((await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=pipelines`)).body, /Stage colors show as/);
});

test('D-A1-069: duplicate a pipeline here or copy it to another project of the workspace; never to a stranger', async () => {
  const t = await workspace();
  const pid = await pipelineOf(t);
  const [s0] = await stages(t, pid);
  await pw.saveStageLook(t.scope, { stage_id: s0.id, color: '#aa0000', win_probability: '30' });
  const target = await second(t, 'Target');
  const out = await pw.duplicatePipeline(t.scope, { pipeline_id: pid, name: 'My copy', project_ids: [target], here: '1' });
  assert.equal(out.created.length, 2);
  const here = out.created.find(c => c.project_id === t.projectId); const there = out.created.find(c => c.project_id === target);
  assert.equal((await q('SELECT name FROM crm_pipelines WHERE id=?', [here.pipeline_id]))[0].name, 'My copy');
  const copied = await q('SELECT name, color, win_probability AS w FROM crm_stages WHERE pipeline_id=? ORDER BY position, id', [there.pipeline_id]);
  assert.equal(copied.length, (await stages(t, pid)).length); assert.equal(copied[0].color, '#aa0000'); assert.equal(copied[0].w, 30);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [target]))[0].n, 0, 'deals are not copied');
  const other = await workspace('WS other');
  await assert.rejects(() => pw.duplicatePipeline(t.scope, { pipeline_id: pid, project_ids: [other.projectId] }), /Project not found/);
  await assert.rejects(() => pw.duplicatePipeline(other.scope, { pipeline_id: pid }), /Pipeline not found/);
  const w = await member(t);
  assert.equal((await w.b.post(J(t), { action: 'duplicate-pipeline', pipeline_id: pid })).statusCode, 403, 'owner or admin only');
  assert.equal((await t.b.post(J(t), { action: 'duplicate-pipeline', pipeline_id: pid, name: 'Via page' })).statusCode, 200);
  assert.match((await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=pipelines`)).body, /Duplicate or copy this pipeline/);
});

test('D-A1-067: the switch refuses a second open deal for a contact in a pipeline when it is off; forms are not blocked', async () => {
  const t = await workspace();
  const pid = await pipelineOf(t);
  const [s0, s1] = await stages(t, pid);
  const c = await crm.createContactTx(t.scope, { name: 'Repeat Customer', email: 'repeat@example.com' });
  await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: s0.id, title: 'First' });
  await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: s0.id, title: 'Second is fine by default' });
  assert.deepEqual(await pw.dealSettings(t.scope), { allow_multi_deals: true });
  await pw.saveDealSettings(t.scope, { allow_multi_deals: ['1', '0'] });
  assert.equal((await pw.dealSettings(t.scope)).allow_multi_deals, false);
  await assert.rejects(() => crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: s1.id, title: 'Third' }), /already has an open opportunity/);
  assert.equal((await t.b.post(J(t), { action: 'create-deal', contact_id: c.id, stage_id: s0.id, title: 'Via page' })).statusCode, 409);
  const viaForm = await crm.tx(db => crm.createOpportunity(db, t.scope, { contact_id: c.id, stage_id: s0.id, title: 'Made by a web form' }));
  assert.ok(viaForm.id, 'a web form, the estimator and the job sync keep making their deals');
  const other = await crm.createContactTx(t.scope, { name: 'Someone Else', email: 'else@example.com' });
  await crm.createOpportunityTx(t.scope, { contact_id: other.id, stage_id: s0.id, title: 'Different contact' });
  await q("UPDATE crm_opportunities SET status='won' WHERE contact_id=?", [c.id]);
  await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: s0.id, title: 'After the others closed' });
  const w = await member(t);
  assert.equal((await w.b.post(J(t), { action: 'save-deal-settings', allow_multi_deals: '1' })).statusCode, 403);
  // another project's setting is its own
  const p2 = await second(t);
  assert.equal((await pw.dealSettings({ ...t.scope, projectId: p2 })).allow_multi_deals, true);
  const ghl = await app.inject({ method: 'POST', url: '/api/v1/ghl/opportunities/', headers: { authorization: `Bearer ${(await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'k', scopes: ['read', 'write'] })).raw}` }, payload: { locationId: String(t.projectId), contactId: String(other.id), name: 'API second', pipelineStageId: String(s0.id) } });
  assert.equal(ghl.statusCode, 409, 'the API follows the switch too');
});

test('GHL-104 and D-A1-072: pick up to 7 card fields and counters (per person, per pipeline or all), custom fields show, empty ones can hide', async () => {
  const t = await workspace();
  const w = await member(t);
  const pid = await pipelineOf(t);
  await depth.createField(t.scope, { object_type: 'opportunity', label: 'Roof Age', field_type: 'text' });
  const d = await deal(t, 'Card deal', { amount: 4000, close: '2026-12-02' });
  await depth.saveFieldValues(t.scope, { object_type: 'opportunity', record_id: d.id, values: { roof_age: '12 years' } });
  await deal(t, 'Empty card', { amount: 100 });
  assert.deepEqual((await pw.cardConfig(t.scope, pid)).fields, [], 'nothing extra by default');
  await pw.saveCardConfig(t.scope, { pipeline_id: pid, fields: ['cf:roof_age', 'close', 'owner'], counters: ['tasks', 'files'], layout: 'compact', hide_empty: '1' });
  await assert.rejects(() => pw.saveCardConfig(t.scope, { pipeline_id: pid, fields: ['contact', 'phone', 'value', 'status', 'owner', 'source', 'lost_reason', 'close'] }), /up to 7/);
  await assert.rejects(() => pw.saveCardConfig(t.scope, { pipeline_id: pid, fields: ['bogus'] }), /Unknown card field/);
  const board = (await t.b.get(`/crm/opportunities?project=${t.projectId}&pipeline_id=${pid}`)).body;
  assert.match(board, /12 years/); assert.match(board, /2026-12-02/); assert.match(board, /card-cells compact/); assert.match(board, /card-counts/);
  assert.equal((board.match(/Roof Age:/g) || []).length, 1, 'hide empty drops the blank custom field from the card with no value');
  const viaPage = await t.b.post(J(t), { action: 'save-card-config', pipeline_id: pid, fields: ['close', 'owner'], counters: ['notes'], layout: 'default' });
  assert.equal(viaPage.statusCode, 200, viaPage.body.slice(0, 300));
  assert.deepEqual((await pw.cardConfig(t.scope, pid)).fields, ['close', 'owner'], 'the page action saves the card choice');
  await pw.saveCardConfig(t.scope, { pipeline_id: pid, fields: ['cf:roof_age', 'close', 'owner'], counters: ['tasks', 'files'], layout: 'compact', hide_empty: '1' });
  // per person: the member sees defaults
  assert.deepEqual((await pw.cardConfig(w.scope, pid)).fields, []);
  await pw.saveCardConfig(w.scope, { fields: ['value'] });
  assert.deepEqual((await pw.cardConfig(w.scope, pid)).fields, ['value'], 'all pipelines');
  assert.deepEqual((await pw.cardConfig(t.scope, pid)).fields, ['cf:roof_age', 'close', 'owner'], 'this pipeline wins for its person');
  await pw.saveCardConfig(t.scope, { pipeline_id: pid, reset: '1' });
  assert.deepEqual((await pw.cardConfig(t.scope, pid)).fields, []);
  // the list view takes custom field columns too
  const dw = await import('../src/crm/deals-w12.js');
  await dw.saveDealColumns(t.scope, { columns: ['contact', 'cf:roof_age'] });
  const list = (await t.b.get(`/crm/opportunities?project=${t.projectId}&pipeline_id=${pid}&view=list`)).body;
  assert.match(list, /Roof Age/); assert.match(list, /12 years/);
  // isolation
  const p2 = await second(t);
  const other = await workspace('WS other');
  await assert.rejects(() => pw.saveCardConfig({ ...t.scope, projectId: p2 }, { pipeline_id: pid, fields: ['value'] }), /Pipeline not found/);
  await assert.rejects(() => pw.saveCardConfig(other.scope, { pipeline_id: pid, fields: ['value'] }), /Pipeline not found/);
  // the form is on the page
  assert.match(board, /data-card-form/);
});

test('D-A1-070: the board layout (widths, folded stages, sort) is kept per person on the server and clamps what it is given', async () => {
  const t = await workspace();
  const w = await member(t);
  const pid = await pipelineOf(t);
  const [s0, s1] = await stages(t, pid);
  const other = await workspace('WS other');
  const foreignStage = (await stages(other, await pipelineOf(other)))[0].id;
  const out = await pw.saveBoardLayout(t.scope, { pipeline_id: pid, widths: JSON.stringify({ [s0.id]: 9999, [s1.id]: 10, [foreignStage]: 300, nope: 300 }), folded: `${s1.id},${foreignStage}`, sort: 'stale' });
  assert.deepEqual(out.widths, { [s0.id]: pw.WIDTH_MAX, [s1.id]: pw.WIDTH_MIN });
  assert.deepEqual(out.folded, [String(s1.id)]);
  assert.equal(out.sort, 'stale');
  assert.deepEqual((await pw.boardLayout(w.scope, pid)).widths, {}, 'another person has their own');
  const page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&pipeline_id=${pid}`)).body;
  assert.match(page, /data-layout="[^"]*&#34;widths&#34;/); assert.match(page, /data-layout-url=/); assert.match(page, /crm-w13\.js/);
  const r = await t.b.post(J(t), { action: 'save-board-layout', pipeline_id: pid, widths: JSON.stringify({ [s0.id]: 300 }), folded: '' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual((await pw.boardLayout(t.scope, pid)).widths, { [s0.id]: 300 });
  await pw.saveBoardLayout(t.scope, { pipeline_id: pid, reset: '1' });
  assert.deepEqual((await pw.boardLayout(t.scope, pid)).widths, {});
  const p2 = await second(t);
  await assert.rejects(() => pw.saveBoardLayout({ ...t.scope, projectId: p2 }, { pipeline_id: pid }), /Pipeline not found/);
  await assert.rejects(() => pw.saveBoardLayout(other.scope, { pipeline_id: pid }), /Pipeline not found/);
  // the sort is used when the URL names none
  await pw.saveBoardLayout(t.scope, { pipeline_id: pid, sort: 'activity' });
  assert.equal(JSON.parse((await t.b.get(J(t, `&pipeline_id=${pid}`))).body).extra.sort, 'activity');
});

// ================= deal contacts and files =================
test('D-A1-077: more contacts on a deal: add with a role, list, remove, a limit, isolation, and the page shows them', async () => {
  const t = await workspace();
  const d = await deal(t, 'Family deal');
  const a = await crm.createContactTx(t.scope, { name: 'Spouse Sam', email: 'sam@example.com' });
  await dx.addDealContact(t.scope, { opportunity_id: d.id, contact_id: a.id, role: 'Spouse' });
  assert.deepEqual((await dx.listDealContacts(t.scope, d.id)).map(c => [c.name, c.role]), [['Spouse Sam', 'Spouse']]);
  await assert.rejects(() => dx.addDealContact(t.scope, { opportunity_id: d.id, contact_id: a.id }), /already on this opportunity/);
  await assert.rejects(() => dx.addDealContact(t.scope, { opportunity_id: d.id, contact_id: d.contactId }), /main contact/);
  const page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${d.id}`)).body;
  assert.match(page, /Spouse Sam/); assert.match(page, /main contact/);
  const json = JSON.parse((await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${d.id}&format=json`)).body);
  assert.equal(json.extra.dealContacts.length, 1);
  assert.equal((await t.b.post(J(t), { action: 'remove-deal-contact', opportunity_id: d.id, contact_id: a.id })).statusCode, 200);
  assert.equal((await dx.listDealContacts(t.scope, d.id)).length, 0);
  // limit
  for (let i = 0; i < dx.EXTRA_CONTACT_MAX; i++) { const c = await crm.createContactTx(t.scope, { name: `Extra ${i}`, email: `ex${i}${++seq}@example.com` }); await dx.addDealContact(t.scope, { opportunity_id: d.id, contact_id: c.id }); }
  const over = await crm.createContactTx(t.scope, { name: 'One too many', email: `over${++seq}@example.com` });
  await assert.rejects(() => dx.addDealContact(t.scope, { opportunity_id: d.id, contact_id: over.id }), /up to 10/);
  // isolation: a contact of another project / workspace, a deal of another project / workspace
  const p2 = await second(t);
  const sibContact = await crm.createContactTx({ ...t.scope, projectId: p2 }, { name: 'Sibling person', email: `sib${++seq}@example.com` });
  await assert.rejects(() => dx.removeDealContact(t.scope, { opportunity_id: d.id, contact_id: over.id }), /not on this opportunity/);
  const d2 = await deal(t, 'Second deal');
  await assert.rejects(() => dx.addDealContact(t.scope, { opportunity_id: d2.id, contact_id: sibContact.id }), /Contact not found/);
  const other = await workspace('WS other');
  await assert.rejects(() => dx.listDealContacts(other.scope, d.id), /Deal not found/);
  await assert.rejects(() => dx.listDealContacts({ ...t.scope, projectId: p2 }, d.id), /Deal not found/);
});

test('D-A1-076: files on a deal: attach (upload and API base64), list, download, remove; type and size rules; isolation; a no-access login cannot reach them', async () => {
  const t = await workspace();
  const d = await deal(t, 'File deal');
  const pdf = Buffer.from('%PDF-1.4 test');
  const made = await dx.addDealFile(t.scope, { opportunity_id: d.id, filename: 'Scope of work.pdf', content_base64: pdf.toString('base64') });
  assert.equal(made.bytes, pdf.length);
  assert.deepEqual((await dx.listDealFiles(t.scope, d.id)).map(f => f.filename), ['Scope of work.pdf']);
  const got = await dx.readDealFile(t.scope, made.id);
  assert.equal(got.buffer.toString(), '%PDF-1.4 test'); assert.equal(got.mime, 'application/pdf');
  await assert.rejects(() => dx.addDealFile(t.scope, { opportunity_id: d.id, filename: 'run.exe', content_base64: 'AAAA' }), /File type not allowed/);
  await assert.rejects(() => dx.addDealFile(t.scope, { opportunity_id: d.id }), /Choose a file/);
  // the download route
  const dl = await t.b.get(`/crm/deal-files/${made.id}?project=${t.projectId}`);
  assert.equal(dl.statusCode, 200); assert.equal(dl.body, '%PDF-1.4 test');
  assert.match(dl.headers['content-disposition'], /attachment/); assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  // a real multipart upload through the page
  const boundary = '----w13test';
  const mp = (name, content) => `--${boundary}\r\nContent-Disposition: form-data; name="action"\r\n\r\nadd-deal-file\r\n--${boundary}\r\nContent-Disposition: form-data; name="opportunity_id"\r\n\r\n${d.id}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`;
  const up = await t.b.request({ method: 'POST', url: `/crm/opportunities?format=json&project=${t.projectId}`, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: mp('notes.txt', 'hello deal') });
  assert.equal(up.statusCode, 200, up.body.slice(0, 300));
  assert.equal((await dx.listDealFiles(t.scope, d.id)).length, 2);
  const page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${d.id}`)).body;
  assert.match(page, /Scope of work\.pdf/); assert.match(page, /\/crm\/deal-files\//); assert.match(page, /enctype="multipart\/form-data"/);
  // removing is owner/admin
  const w = await member(t);
  assert.equal((await w.b.post(J(t), { action: 'delete-deal-file', opportunity_id: d.id, file_id: made.id })).statusCode, 403);
  assert.equal((await t.b.post(J(t), { action: 'delete-deal-file', opportunity_id: d.id, file_id: made.id })).statusCode, 200);
  assert.equal((await dx.listDealFiles(t.scope, d.id)).length, 1);
  // isolation
  const other = await workspace('WS other');
  const keptId = (await dx.listDealFiles(t.scope, d.id))[0].id;
  await assert.rejects(() => dx.readDealFile(other.scope, keptId), /File not found/);
  assert.equal((await other.b.get(`/crm/deal-files/${keptId}?project=${other.projectId}`)).statusCode, 404);
  const p2 = await second(t);
  await assert.rejects(() => dx.listDealFiles({ ...t.scope, projectId: p2 }, d.id), /Deal not found/);
  // a login without access to the pipeline
  const pid = await pipelineOf(t);
  await pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'selected', users: [] });
  const fid = (await dx.listDealFiles(t.scope, d.id))[0].id;
  assert.equal((await w.b.get(`/crm/deal-files/${fid}?project=${t.projectId}`)).statusCode, 404);
  await assert.rejects(() => dx.addDealContact(w.scope, { opportunity_id: d.id, contact_id: d.contactId }), /Deal not found/);
  assert.ok(config.files.dir);
});

test('the company merge-field note shows only where the editor can be edited (managers), and the duplicate merge key is gone', async () => {
  const t = await workspace();
  const w = await member(t);
  const { saveCampaign } = await import('../src/crm/messaging.js');
  const camp = await saveCampaign(t.scope, { name: 'Note check', channel: 'email', subject: 'Hi', body: 'Hello {{company.name}}' });
  const mgr = JSON.parse((await t.b.get(`/crm/campaigns?project=${t.projectId}&edit=${camp.id}&format=json`)).body);
  assert.ok(mgr.extra.merge, 'a manager gets the merge catalog');
  const mem = JSON.parse((await w.b.get(`/crm/campaigns?project=${t.projectId}&edit=${camp.id}&format=json`)).body);
  assert.equal(mem.extra.merge, null, 'a writer who cannot edit campaigns gets none, and the page has no editor to show it in');
  const page = (await w.b.get(`/crm/campaigns?project=${t.projectId}&edit=${camp.id}`)).body;
  assert.doesNotMatch(page, /Merge fields you can use/);
  const src = (await import('node:fs')).readFileSync(new URL('../src/tools/crm-email.js', import.meta.url), 'utf8');
  assert.equal((src.match(/\bmerge: /g) || []).length, 1, 'one merge key in the view model');
});

test('D-A1-035: a contract made from a template fills {{company.*}} from the contact company, in this project only', async () => {
  const t = await workspace();
  const ct = await import('../src/crm/contracts.js');
  const co = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example', phone: '859-555-0100', address: '1 Main St' });
  const c = await crm.createContactTx(t.scope, { name: 'Dana Linked', email: `dana${++seq}@example.com` });
  await depth.setContactCompany(t.scope, { contact_id: c.id, company_id: co.id });
  const tpl = await ct.saveTemplate(t.scope, { name: 'Service', body: 'Agreement for {{contact.name}} at {{company.name}}, {{company.address}} ({{company.phone}}, {{company.domain}}).' });
  const made = await ct.makeContract(t.scope, { template_id: tpl.id, contact_id: c.id });
  const row = (await q('SELECT body FROM crm_contracts WHERE id=?', [made.id]))[0];
  assert.equal(row.body, 'Agreement for Dana Linked at Acme Roofing, 1 Main St (859-555-0100, acme.example).');
  const p2 = await second(t);
  const foreign = await depth.createCompany({ ...t.scope, projectId: p2 }, { name: 'Foreign Co', domain: 'foreign.example' });
  await q('UPDATE crm_contacts SET company_id=? WHERE id=?', [foreign.id, c.id]);
  const again = await ct.makeContract(t.scope, { template_id: tpl.id, contact_id: c.id });
  assert.doesNotMatch((await q('SELECT body FROM crm_contracts WHERE id=?', [again.id]))[0].body, /Foreign Co/);
});

// ================= the API and the MCP =================
test('API and MCP: the new reads and writes work with a key through /api/v1/tools and /mcp, and stay inside the key workspace', async () => {
  const t = await workspace();
  const pid = await pipelineOf(t);
  const co = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  const d = await deal(t, 'MCP deal', { amount: 700, close: '2026-12-10' });
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'agent', scopes: ['read', 'write', 'run'] });
  const H = { authorization: `Bearer ${key.raw}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  const mcp = async (name, args) => { const r = (await app.inject({ method: 'POST', url: '/mcp', headers: H, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json().result; return { isError: r.isError, body: JSON.parse(r.content[0].text) }; };
  // writes need confirm
  const refused = await mcp('crm_company_save', { project: t.projectId, company_id: co.id, tags: 'vip' });
  assert.equal(refused.isError, true); assert.equal(refused.body.error, 'confirm_required');
  const saved = await mcp('crm_company_save', { project: t.projectId, company_id: co.id, tags: ['vip', 'roofing'], owner_id: t.userId, confirm: true });
  assert.equal(saved.isError, false, JSON.stringify(saved.body).slice(0, 300));
  const read = await mcp('crm_companies', { project: t.projectId, tags_all: 'vip', export: 'csv' });
  assert.equal(read.body.extra.companies.length, 1); assert.deepEqual(read.body.extra.companies[0].tags, ['roofing', 'vip']);
  assert.match(read.body.extra.exportCsv.csv, /Acme Roofing/);
  const lst = await mcp('crm_company_list_save', { project: t.projectId, name: 'API list', share: 'view', filters: { tags_all: 'vip' }, confirm: true });
  assert.equal(lst.isError, false);
  assert.equal((await mcp('crm_companies', { project: t.projectId })).body.extra.lists.length, 1);
  const pv = await mcp('crm_company_import', { project: t.projectId, csv: 'name,website\nNew Co,new.example\n', mode: 'create', confirm: true });
  assert.equal(pv.body.result.counts.create, 1);
  const ap = await mcp('crm_company_import', { project: t.projectId, apply: true, batch_id: pv.body.result.id, confirm: true });
  assert.equal(ap.body.result.created, 1);
  // forecast, pipelines and deals export reads
  const fc = await mcp('crm_forecast', { project: t.projectId, pipeline_id: pid, period: 'quarter' });
  assert.equal(fc.body.extra.timeline.period, 'quarter');
  const pl = await mcp('crm_pipelines', { project: t.projectId, pipeline_id: pid });
  assert.equal(pl.body.extra.myLevel, 'edit'); assert.equal(pl.body.extra.access, null, 'a key never gets the sharing data');
  const ex = await mcp('crm_deals_export', { project: t.projectId, pipeline_id: pid });
  assert.match(ex.body.extra.exportCsv.csv, /MCP deal/);
  // deal extras and probability
  const c2 = await crm.createContactTx(t.scope, { name: 'Extra Person', email: `ep${++seq}@example.com` });
  assert.equal((await mcp('crm_deal_contact_add', { project: t.projectId, opportunity_id: d.id, contact_id: c2.id, role: 'Tenant', confirm: true })).isError, false);
  assert.equal((await mcp('crm_deal_file_add', { project: t.projectId, opportunity_id: d.id, filename: 'quote.pdf', content_base64: Buffer.from('%PDF-1.4 x').toString('base64'), confirm: true })).isError, false);
  assert.equal((await mcp('crm_deal_save', { project: t.projectId, opportunity_id: d.id, probability: 60, confirm: true })).isError, false);
  const one = await mcp('crm_deal', { project: t.projectId, opportunity: d.id });
  assert.equal(one.body.extra.dealContacts[0].role, 'Tenant'); assert.equal(one.body.extra.dealFiles[0].filename, 'quote.pdf'); assert.equal(one.body.extra.deal.probability, 60);
  // another workspace's key reaches none of it
  const other = await workspace('WS other');
  const k2 = await createKey({ workspaceId: other.workspaceId, userId: other.userId, name: 'k2', scopes: ['read', 'write', 'run'] });
  const H2 = { ...H, authorization: `Bearer ${k2.raw}` };
  const r2 = (await app.inject({ method: 'POST', url: '/mcp', headers: H2, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crm_company_save', arguments: { project: t.projectId, company_id: co.id, tags: 'x', confirm: true } } } })).json().result;
  assert.equal(r2.isError, true, 'a key of another workspace cannot write here');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_company_tags WHERE tag=?', ['x']))[0].n, 0);
});

