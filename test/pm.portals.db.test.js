// Exercise synthetic, token-scoped owner and resident views. No sends or money movement.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createContactTx } = await import('../src/crm/store.js');
const { seedPropertyManagement } = await import('../src/pm/seeds.js');
const pm = await import('../src/pm/properties.js');
const { createLease, activateLease } = await import('../src/pm/leases.js');
const { createRequest, makeWorkOrder } = await import('../src/pm/requests.js');
const { createCrew, setWorkOrderStatus } = await import('../src/field/work-orders.js');
const { scheduleInspection } = await import('../src/pm/inspections.js');
const { createTenantLink, readTenantLink, tenantView, tenantPhotoTarget } = await import('../src/pm/tenant-portal.js');
const { createOwnerLink } = await import('../src/pm/portal.js');
let app;
before(async()=>{app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
beforeEach(resetTables);

async function home() {
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:'apartment@example.org',password:'longenough123',workspaceName:'West Hill',plan:'pro'});
  await setWorkspaceApps(workspaceId,['pm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Rentals','rentals.example')",[workspaceId])).insertId;
  const scope={workspaceId,userId,projectId};
  await seedPropertyManagement(scope);
  const property=await pm.createProperty(scope,{name:'Oak Place',unit_labels:'Upper\nLower'});
  const owner=await createContactTx(scope,{name:'Lynn Owner',email:'lynn@example.org'});
  await pm.addOwner(scope,{property_id:property.id,contact_id:owner.id,pct:'100'});
  const resident=await createContactTx(scope,{name:'Jordan Resident',email:'jordan@example.org'});
  const unit=(await pm.readProperty(scope,property.id)).units[0];
  const lease=await createLease(scope,{unit_id:unit.id,tenant_contact_id:resident.id,start_on:'2026-01-01',rent:'1250'});
  await activateLease(scope,{lease_id:lease.id});
  const rental=await createTenantLink(scope,{lease_id:lease.id});
  const owned=await createOwnerLink(scope,{property_id:property.id,contact_id:owner.id});
  return {scope,unit,lease,resident,owner,property,owned,rental,b:createBrowser(app)};
}

test('resident balances apply credits once and separate overdue, due today and future obligations',async()=>{
  const {scope:s,lease,resident,rental,b}=await home();
  const ids=[s.workspaceId,s.projectId];
  const sibling=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','other.example')",[s.workspaceId])).insertId;
  const charge=async(due,projectId,status='issued',paid=0,credit=0)=>{
    const {insertId}=await q("INSERT INTO crm_documents(workspace_id,project_id,kind,status,contact_id,due_date,total_cents,paid_cents,credited_cents) VALUES (?,?,'invoice',?,?,?,125000,?,?)",
      [s.workspaceId,projectId,status,resident.id,due,paid,credit]);
    await q("INSERT INTO pm_charges(workspace_id,project_id,lease_id,kind,period,due_on,amount_cents,status,document_id) VALUES (?,?,?,'rent',?,?,125000,'posted',?)",
      [...ids,lease.id,due.slice(0,7),due,insertId]);
    return insertId;
  };
  await charge('2026-01-01',s.projectId,'paid',125000);
  await charge('2026-02-01',s.projectId,'partial',45000,1000);
  await charge('2026-03-01',s.projectId);
  await charge('2026-04-01',s.projectId);
  const foreign=await charge('2026-05-01',sibling);
  const view=await tenantView(await readTenantLink(rental.token),{today:'2026-03-01'});
  assert.equal(view.balance_cents,329000);
  assert.deepEqual([view.past_due_cents,view.due_today_cents,view.upcoming_cents],[79000,125000,125000]);
  assert.deepEqual(view.invoices.map(i=>[i.timing,i.paid_cents,i.credited_cents]),[['overdue',45000,1000],['today',0,0],['upcoming',0,0]]);
  assert.deepEqual(view.settled.map(i=>[i.due_date,i.paid_cents]),[['2026-01-01',125000]]);
  assert.equal((await b.get(rental.path+'/open/'+foreign)).statusCode,404);
  const html=load((await b.get(rental.path)).body);
  assert.equal(html('[href="/signup"],[href="/login"]').length,0);
  assert.equal(html('#balance').length,1);
  assert.match(html('#balance').text(),/450\.00 paid/);
  assert.match(html('#balance').text(),/10\.00 credited/);
});

test('resident and owner show the actual Eastern service window only after dispatch',async()=>{
  const {scope:s,lease,unit,rental,owned,b}=await home();
  const crew=await createCrew(s,{name:'Internal Trade'});
  const r=await createRequest(s,{unit_id:unit.id,description:'Sink is clogged'});
  await q('UPDATE pm_requests SET lease_id=? WHERE workspace_id=? AND project_id=? AND id=?',[lease.id,s.workspaceId,s.projectId,r.id]);
  const w=await makeWorkOrder(s,{request_id:r.id,crew_id:crew.id,scheduled_start:'2026-11-23T19:30',scheduled_end:'2026-11-23T20:00',instructions:'Secret lockbox note'});
  const request=async()=>(await b.get(rental.path+'?format=json')).json().requests[0];
  assert.equal((await request()).visit,null);
  await setWorkOrderStatus(s,{work_order_id:w.work_order_id,status:'dispatched'});
  const appointment=await request();
  assert.equal(appointment.visit,'2026-11-23 19:30–20:00 ET');
  assert.doesNotMatch(JSON.stringify(appointment),/Internal Trade|Secret lockbox/);
  const owner=(await b.get(owned.path+'?format=json')).json();
  assert.equal(owner.work_orders[0].visit,appointment.visit);
  assert.equal(owner.work_orders[0].scheduled,'2026-11-23');
  const page=load((await b.get(rental.path)).body);
  assert.match(page('#requests').text(),/2026-11-23 19:30–20:00 ET/);
  assert.equal(page('a[href="#requests"]').length,1);
  assert.equal(page('#requests a[href*="?tenant="]').length,1);
  assert.doesNotMatch(page.text(),/Internal Trade|Secret lockbox/);
});

test('former owners retain their own response history without seeing later edits to the property or work order',async()=>{
  const {scope:s,property,unit,owned,b}=await home();
  const r=await createRequest(s,{unit_id:unit.id,description:'Repair the gutter'});
  const w=await makeWorkOrder(s,{request_id:r.id,nte:'225'});
  const share=(await pm.readProperty(s,property.id)).owners[0];
  await pm.endOwnership(s,{property_id:property.id,ownership_id:share.id});
  await q("UPDATE field_work_orders SET title='Buyer private work' WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,w.work_order_id]);
  await q("UPDATE pm_properties SET name='Buyer new home' WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,property.id]);
  const result=await b.get(owned.path+'?format=json');
  assert.doesNotMatch(result.body,/Buyer/);
  assert.equal(result.json().approvals[0].status,'expired');
  const page=load((await b.get(owned.path)).body);
  assert.equal(page('[href="/signup"],[href="/login"],[data-form^=approval]').length,0);
  assert.match(page.text(),/Former property/);
  assert.equal(page('a[href="#history"]').length,1);
});

test('conditional inspection items have the same visibility for answers, photos and the portal page',async()=>{
  const {scope:s,lease,unit,rental,b}=await home();
  const inspection=await scheduleInspection(s,{unit_id:unit.id,kind:'move_in',lease_id:lease.id});
  const [first,hidden]=await q('SELECT id,position FROM field_checklist_items WHERE checklist_id=? AND required_photo_stage IS NULL ORDER BY position,id LIMIT 2',[inspection.checklist_id]);
  await q('UPDATE field_checklist_items SET `condition`=? WHERE id=?',[JSON.stringify({item_position:first.position,when:'done'}),hidden.id]);
  const items=async()=>(await b.get(rental.path+'?format=json')).json().inspections[0].items;
  assert.equal((await items()).some(i=>i.id===hidden.id),false);
  const data={inspection_id:inspection.id,item_id:hidden.id,done:'1'};
  const change=body=>b.post(rental.path+'/inspection?format=json',body);
  assert.equal((await change(data)).statusCode,404);
  assert.equal(Number((await one('SELECT done FROM field_checklist_items WHERE id=?',[hidden.id])).done),0);
  await assert.rejects(tenantPhotoTarget(await readTenantLink(rental.token),data),{statusCode:404});
  assert.equal((await change({...data,item_id:first.id})).statusCode,200);
  assert.equal((await items()).some(i=>i.id===hidden.id),true);
});

test('both portals give an office fallback if the intake form is off',async()=>{
  const {scope:s,owned,rental,b}=await home();
  await q('UPDATE crm_forms SET active=0 WHERE project_id=? AND workspace_id=?',[s.projectId,s.workspaceId]);
  for(const path of [rental.path,owned.path]){
    const res=await b.get(path);
    assert.equal(res.statusCode,200);
    assert.match(res.headers['cache-control'],/no-store/);
    const page=load(res.body);
    assert.match(page.text(),/contact the office/i);
    assert.equal(page('a[href*="/f/"]').length,0);
    assert.equal(page('[href="/signup"],[href="/login"]').length,0);
  }
});

test('a shared unit job keeps insurance and management documents with the correct recipient', async () => {
  const {scope:s, lease, unit, property, owned, rental, b} = await home();
  const {job_id} = await scheduleInspection(s, {unit_id:unit.id, kind:'move_in', lease_id:lease.id});
  const document = async (name, type) => {
    const {insertId} = await q(`INSERT INTO field_documents
      (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access, doc_type, expires_on, created_at)
      VALUES (?,?,?,?,'application/pdf',1,REPEAT('a',64),?,'customer',?,'2026-01-02','2026-01-02 12:00:00')`,
    [s.workspaceId, s.projectId, job_id, name, name, type]);
    return insertId;
  };
  const renter = await document('Renter policy', 'renters_insurance');
  const homeowner = await document('Homeowner policy', 'owner_insurance');
  const agreement = await document('Management agreement', null);
  const contract = await document('Resident lease', null);
  await q('UPDATE pm_properties SET mgmt_document_id=? WHERE id=? AND workspace_id=? AND project_id=?', [agreement, property.id, s.workspaceId, s.projectId]);
  await q('UPDATE pm_leases SET document_id=? WHERE id=? AND workspace_id=? AND project_id=?', [contract, lease.id, s.workspaceId, s.projectId]);
  const docs = async path => (await b.get(path + '?format=json')).json().documents;
  assert.deepEqual((await docs(owned.path)).map(d => d.id), [homeowner, agreement]);
  assert.deepEqual((await docs(rental.path)).map(d => d.id), [renter, contract]);
  for (const [path, id] of [[rental.path, homeowner], [rental.path, agreement], [owned.path, renter], [owned.path, contract]]) {
    assert.equal((await b.get(path + '/doc/' + id)).statusCode, 404);
  }
  for (const path of [rental.path, owned.path]) {
    for (const doc of await docs(path)) assert.deepEqual(Object.keys(doc).sort(), ['id', 'name', 'size_bytes', 'url']);
    const section = load((await b.get(path)).body)('#documents').text();
    assert.doesNotMatch(section, /Renters insurance|Owner insurance|2026-01-02|Expired/);
  }
});

test('owners can follow their own repair requests before dispatch without resident or staff details', async () => {
  const {scope:s, owner, resident, unit, owned, b} = await home();
  const mine = await createRequest(s, {unit_id:unit.id, contact_id:owner.id, description:'Restore the front light', availability:'Sensitive availability'});
  await createRequest(s, {unit_id:unit.id, contact_id:resident.id, description:'Private resident request'});
  const res = await b.get(owned.path + '?format=json');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().requests.map(r => [r.id, r.status, r.property_name]), [[mine.id, 'new', 'Oak Place']]);
  assert.doesNotMatch(res.body, /Sensitive availability|Private resident request/);
  const content = load((await b.get(owned.path)).body);
  assert.match(content('#reports').text(), new RegExp('#' + mine.id + '\\b'));
  assert.equal(content('a[href="#reports"]').length, 1);
});
