// test/next-wave-5pack.routes.test.js — Next-Wave 5-Pack (migrations 642-645) route wiring:
// the 7 mounted routes answer under a real session, financial routes refuse a role without
// money.view (403), and a project from another workspace is refused (404, tenant isolation).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.GEOCODE_ENABLED = '0';
const ok = await dbAvailable();
const {createProperty}=await import('../src/pm/properties.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
const json = (res) => JSON.parse(res.body);

async function tenant(email, label) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: label });
  await setWorkspaceApps(workspaceId,['field','pm','books','crm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, label, `${label.toLowerCase()}.example`]);
  return { workspaceId, userId, pid: Number(p.insertId), b: browser(userId, workspaceId) };
}

test('owner: all 7 routes answer and writes land in the caller scope only', async () => {
  const a = await tenant('nw-owner-a@test.example', 'Alpha');
  const contact = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [a.workspaceId, a.pid, 'Tenant One', 't1@alpha.example']);

  const dil = await a.b.post('/api/books/diligence/snapshot', { project: a.pid, label: 'NW snapshot', invoices: [{ customer_id: 1, customer_name: 'Alpha Co', paid_cents: 100000 }] });
  assert.equal(dil.statusCode, 200, dil.body);
  assert.equal(json(dil).saved, true);
  const dilRow = await one('SELECT workspace_id, project_id FROM books_diligence_snapshots');
  assert.deepEqual([Number(dilRow.workspace_id), Number(dilRow.project_id)], [a.workspaceId, a.pid]);

  const gbb = await a.b.post('/api/field/pricebook/gbb', { project: a.pid, packages: [{ group_key: 'roof', tier: 'good', title: 'Good', items: [{ qty: 1, unit_cost_cents: 60000, unit_price_cents: 120000 }] }] });
  assert.equal(gbb.statusCode, 200, gbb.body);
  assert.equal(json(gbb).cards[0].tier, 'good');

  const property=await createProperty({...a,projectId:a.pid},{name:'Oak St'});
  const stmt = await a.b.post('/api/pm/owner-statement/build', { project: a.pid, persist: true, propertyId: property.id, propertyName: 'Oak St', periodStart: '2026-11-01', periodEnd: '2026-11-30', ledgerEntries: [{ kind: 'rent', amount_cents: 200000 }], managementFeePct: 10 });
  assert.equal(stmt.statusCode, 200, stmt.body);
  assert.equal(json(stmt).statement.management_fee_cents, 20000);
  const stmtRow = await one('SELECT workspace_id, project_id FROM pm_owner_statements');
  assert.deepEqual([Number(stmtRow.workspace_id), Number(stmtRow.project_id)], [a.workspaceId, a.pid]);

  const queue = await a.b.post('/api/pm/lease-renewals/preview', { project: a.pid, leases: [{ id: 1, status: 'active', end_date: '2027-01-15', tenant_name: 'Sam' }], windowDays: 90 });
  assert.equal(queue.statusCode, 200, queue.body);
  assert.equal(json(queue).total_upcoming, 1);

  const scr = await a.b.post('/pm/screening/request', { project: a.pid, contactId: Number(contact.insertId), applicantConsent: true });
  assert.equal(scr.statusCode, 200, scr.body);
  assert.equal(json(scr).draft.live_dispatch, false);
  assert.equal(json(scr).draft.status, 'draft_pending_provider');
  const scrRow = await one('SELECT workspace_id, project_id, applicant_consent FROM pm_screening_requests');
  assert.deepEqual([Number(scrRow.workspace_id), Number(scrRow.project_id), Number(scrRow.applicant_consent)], [a.workspaceId, a.pid, 1]);

  const pack = await a.b.post('/clay/facility-pack/create', { project: a.pid, preset: 'church_assembly', facilityName: 'River Valley Hall' });
  assert.equal(pack.statusCode, 200, pack.body);
  assert.equal(json(pack).pack.cards.length, 7);
  const packRow = await one('SELECT workspace_id, project_id FROM clay_facility_pack_instances');
  assert.deepEqual([Number(packRow.workspace_id), Number(packRow.project_id)], [a.workspaceId, a.pid]);

  const boot = await a.b.get('/api/ios/bootstrap?quality_preset=compact&domain=verticalagent');
  assert.equal(boot.statusCode, 200, boot.body);
  assert.equal(json(boot).bootstrap.build_number, 5);
  assert.equal(json(boot).bootstrap.features.outbound_send_enabled, false);
});

test('money.view gate: a role without money.view gets 403 on Diligence Room and Owner Statements', async () => {
  const a = await tenant('nw-owner-gate@test.example', 'Gatehouse');
  const member = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'nw-nomoney@test.example', hashPassword('longenough123'), 'No Money', 'member']);
  const role = await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [a.workspaceId, 'Field only', JSON.stringify(['jobs.view', 'jobs.edit'])]);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [a.workspaceId, Number(member.insertId), Number(role.insertId)]);
  const b = browser(Number(member.insertId), a.workspaceId);

  const dil = await b.post('/api/books/diligence/snapshot', { project: a.pid, invoices: [] });
  assert.equal(dil.statusCode, 403, dil.body);
  const stmt = await b.post('/api/pm/owner-statement/build', { project: a.pid, persist: true, propertyId: 7, periodStart: '2026-11-01', periodEnd: '2026-11-30', ledgerEntries: [] });
  assert.equal(stmt.statusCode, 403, stmt.body);
  assert.equal(await one('SELECT COUNT(*) AS n FROM books_diligence_snapshots').then((r) => Number(r.n)), 0);
  assert.equal(await one('SELECT COUNT(*) AS n FROM pm_owner_statements').then((r) => Number(r.n)), 0);
});

test('tenant isolation: another workspace cannot write into this project (404, nothing saved)', async () => {
  const a = await tenant('nw-owner-iso-a@test.example', 'Isoalpha');
  const b = await tenant('nw-owner-iso-b@test.example', 'Isobravo');

  const dil = await b.b.post('/api/books/diligence/snapshot', { project: a.pid, invoices: [] });
  assert.equal(dil.statusCode, 404, dil.body);
  const scr = await b.b.post('/pm/screening/request', { project: a.pid, contactId: 1, applicantConsent: true });
  assert.equal(scr.statusCode, 404, scr.body);
  const pack = await b.b.post('/clay/facility-pack/create', { project: a.pid, facilityName: 'Sneaky Hall' });
  assert.equal(pack.statusCode, 404, pack.body);

  assert.equal(await one('SELECT COUNT(*) AS n FROM books_diligence_snapshots').then((r) => Number(r.n)), 0);
  assert.equal(await one('SELECT COUNT(*) AS n FROM pm_screening_requests').then((r) => Number(r.n)), 0);
  assert.equal(await one('SELECT COUNT(*) AS n FROM clay_facility_pack_instances').then((r) => Number(r.n)), 0);
});

test('PM statements use the visible property and actual balance. Draft screening cannot borrow consent or contacts',async()=>{
  const a=await tenant('pmone@test.example','One'),b=await tenant('pmtwo@test.example','Two');
  const property=await createProperty({...a,projectId:a.pid},{name:'Original name'});
  const foreign=await createProperty({...b,projectId:b.pid},{name:'Foreign'});
  const add=async t=>(await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Contact')",[t.workspaceId,t.pid])).insertId;
  const contactId=await add(a),other=await add(b);
  const statement=changes=>a.b.post('/api/pm/owner-statement/build',{project:a.pid,propertyId:property.id,propertyName:'Fake name',
    periodStart:'2026-11-01',periodEnd:'2026-11-30',openingBalanceCents:10000,reserveHoldCents:10000,...changes});
  const screening=changes=>a.b.post('/pm/screening/request',{project:a.pid,contactId,propertyId:property.id,...changes});
  assert.equal((await statement({propertyId:foreign.id,persist:true})).statusCode,404);
  assert.equal((await statement({persist:'false'})).statusCode,400);
  assert.equal((await statement({periodStart:'2026-02-30'})).statusCode,400);
  assert.equal((await statement({periodEnd:'2025-11-30'})).statusCode,400);
  for(const invalid of ['bad',true,1.3,-1e17]) assert.equal((await statement({actualTrustBalanceCents:invalid})).statusCode,400);
  const draft=json(await statement({persist:true})).statement;
  assert.equal(draft.property_name,'Original name');
  assert.equal(draft.trust_reconciled,false);
  assert.equal(draft.trust_variance_cents,null);
  assert.equal(json(await statement({actualTrustBalanceCents:0})).statement.trust_variance_cents,-10000);
  assert.equal((await statement({persist:true})).statusCode,409);
  assert.equal((await screening({contactId:other})).statusCode,404);
  assert.equal((await screening({propertyId:foreign.id})).statusCode,404);
  assert.equal((await screening({applicantConsent:'false'})).statusCode,400);
  assert.equal((await screening({applicantConsent:1})).statusCode,400);
  assert.equal(Number((await one('SELECT count(*) n FROM pm_screening_requests')).n),0);
  await setWorkspaceApps(a.workspaceId,['pm'],{status:'canceled'});
  assert.equal((await statement({})).statusCode,403);
  assert.equal((await screening({})).statusCode,403);
});

test('listed-property roles cannot save drafts or access statements for another building',async()=>{
  const a=await tenant('pmlist@test.example','Scoped');
  const prop=await createProperty({...a,projectId:a.pid},{name:'Hidden'});
  const member=await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Desk','disabled','member')",[a.workspaceId,'pmuser@test.example']);
  const role=await q('INSERT INTO field_roles(workspace_id,name,permissions) VALUES (?,?,?)',[a.workspaceId,'PM list',JSON.stringify(['properties.view','properties.assigned_only','leases.view','leases.edit','money.view','money.edit'])]);
  await q('INSERT INTO field_user_roles(workspace_id,user_id,role_id) VALUES (?,?,?)',[a.workspaceId,member.insertId,role.insertId]);
  const desk=browser(member.insertId,a.workspaceId);
  const data={project:a.pid,propertyId:prop.id,periodStart:'2026-11-01',periodEnd:'2026-11-30'};
  assert.equal((await desk.post('/api/pm/owner-statement/build',data)).statusCode,404);
  assert.equal((await desk.post('/pm/screening/request',{...data,contactId:99999})).statusCode,404);
  assert.ok((await desk.post('/pm/screening/request',{project:a.pid,contactId:1})).statusCode>=400);
});
