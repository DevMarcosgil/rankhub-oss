import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setFeature } = await import('../src/field/settings.js');
let app;
before(async () => { assert.ok(ok); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app.close(); await closePool(); });

async function tenant(email = 'office@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: email, plan: 'pro' });
  const project = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Roof', 'roof.example'])).insertId;
  const contact = (await q('INSERT INTO crm_contacts (workspace_id,project_id,name) VALUES (?,?,?)', [workspaceId, project, 'Quinn'])).insertId;
  const job = (await q('INSERT INTO field_jobs (workspace_id,project_id,contact_id,job_code,address) VALUES (?,?,?,?,?)', [workspaceId, project, contact, 'Elm', '9 Elm St'])).insertId;
  const order = (await q("INSERT INTO field_material_orders (workspace_id,project_id,job_id,status) VALUES (?,?,?,'draft')", [workspaceId, project, job])).insertId;
  await q("INSERT INTO field_material_order_lines (workspace_id,order_id,position,supplier,name,sku,qty,unit,unit_cost_cents) VALUES (?,?,1,'Supplier','Flashing','F-9',2.125,'roll',400)", [workspaceId, order]);
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const browser = createBrowser(app, { cookie });
  const convert = (target, request_key = randomUUID(), source = order) => browser.post(`/field/order?format=json&project=${project}&order=${source}`, { action: 'convert-material-order', order: String(source), target, request_key });
  return { workspaceId, project, job, contact, order, convert, browser, scope: { workspaceId, projectId: project, userId } };
}

test('material order converts through the page to independent draft estimates, invoices and work orders; retry returns the same draft', async () => {
  const a = await tenant();
  const page = await a.browser.get(`/field/order?project=${a.project}&order=${a.order}`);
  assert.match(page.body, /convert-material-order/);
  const keys = new Map();
  for (const target of ['estimate', 'invoice', 'work_order']) {
    const key = randomUUID(); keys.set(target, key);
    const [first, again] = await Promise.all([a.convert(target, key), a.convert(target, key)]);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(again.statusCode, 200, again.body);
    assert.equal(again.json().result.id, first.json().result.id);
    assert.ok(first.json().redirect.includes(target === 'work_order' ? '/field/work-orders?' : '/field/payments?'));
  }
  const docs = await q('SELECT * FROM crm_documents WHERE field_job_id=? ORDER BY kind', [a.job]);
  assert.deepEqual(docs.map(d => [d.kind, d.status, Number(d.contact_id), Number(d.total_cents), d.public_token]), [['estimate', 'draft', a.contact, 850, null], ['invoice', 'draft', a.contact, 850, null]]);
  const lines = await q('SELECT * FROM crm_document_lines WHERE project_id=? ORDER BY id', [a.project]);
  assert.equal(lines.length, 2);
  assert.ok(lines.every(l => l.description === 'Flashing' && l.unit === 'roll' && Number(l.quantity_milli) === 2125 && Number(l.unit_price_cents) === 400));
  assert.ok(lines.every(l => l.detail === 'SKU F-9' && Number(l.cost_cents) === 400 && Number(l.sub_total_cents) === 850));
  const [wo] = await q('SELECT * FROM field_work_orders WHERE job_id=?', [a.job]);
  assert.equal(wo.status, 'draft');
  assert.equal(Number(wo.total_cents), 850);
  const [item] = await q('SELECT * FROM field_work_order_items WHERE work_order_id=?', [wo.id]);
  assert.equal(item.source, 'order'); assert.equal(item.unit, 'roll'); assert.equal(Number(item.qty), 2.125);
  await q("UPDATE field_material_order_lines SET qty=1 WHERE order_id=?", [a.order]);
  assert.equal(Number((await q('SELECT quantity_milli FROM crm_document_lines WHERE id=?', [lines[0].id]))[0].quantity_milli), 2125);
  assert.equal(Number((await q('SELECT qty FROM field_work_order_items WHERE id=?', [item.id]))[0].qty), 2.125);
  assert.equal((await a.convert('invoice', keys.get('estimate'))).statusCode, 409);
});

test('material order conversion respects workspace and feature settings, and rolls back a draft that cannot take a line', async () => {
  const a = await tenant(); const b = await tenant('other@example.com');
  assert.equal((await b.convert('estimate', randomUUID(), a.order)).statusCode, 404);
  await setFeature(a.workspaceId, 'jobs.material_order_conversion', false);
  assert.equal((await a.convert('invoice')).statusCode, 409);
  await setFeature(a.workspaceId, 'jobs.material_order_conversion', true);
  await q('UPDATE field_material_order_lines SET qty=100001 WHERE order_id=?', [a.order]);
  assert.equal((await a.convert('estimate')).statusCode, 400);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=?', [a.project]))[0].n, 0);
  assert.equal((await q('SELECT status FROM field_material_orders WHERE id=?', [a.order]))[0].status, 'draft');
});

test('office catalog identity survives templates, order copies, conversion and final issue; a legacy duplicate SKU is never guessed', async () => {
  const a = await tenant();
  const locations = await Promise.all(['West', 'East'].map(name => q('INSERT INTO workspace_locations (workspace_id,name) VALUES (?,?)', [a.workspaceId, name])));
  const [west, east] = locations.map(r => r.insertId);
  const addItem = (name, sku, office) => q("INSERT INTO field_catalog (workspace_id,project_id,name,type,measure_key,unit,sku,cost_cents,location_id) VALUES (?,?,?,'material','each','roll',?,400,?)", [a.workspaceId, a.project, name, sku, office]);
  const local = (await addItem('Flashing', 'F-9', west)).insertId;
  await q('UPDATE field_jobs SET location_id=? WHERE id=?', [west, a.job]);
  const tpl = (await q('INSERT INTO field_order_templates (workspace_id,project_id,name,items) VALUES (?,?,?,?)', [a.workspaceId, a.project, 'Metal', JSON.stringify([{ catalog_id: local, name: 'Flashing', sku: 'F-9', qty: 2, unit: 'roll', supplier: 'Supply' }])])).insertId;
  const { startOrderFromTemplate } = await import('../src/field/order.js');
  const { duplicateOrder } = await import('../src/field/order-copy.js');
  const { finalize } = await import('../src/crm/payments.js');
  const started = await startOrderFromTemplate(a.scope, { job_id: a.job, template_id: tpl });
  const copy = await duplicateOrder(a.scope, { order_id: started.id });
  const doc = (await a.convert('estimate', randomUUID(), copy.id)).json().result;
  const work = (await a.convert('work_order', randomUUID(), copy.id)).json().result;
  const wo = await import('../src/field/work-orders.js');
  const [wi] = await wo.listItems(a.scope, work.id);
  assert.equal(wi.catalog_id, local);
  await wo.setItems(a.scope, { id: work.id, item_id: wi.id, item_name: wi.name, item_type: wi.type, item_qty: '3', item_unit_cost: '4' });
  assert.equal((await wo.listItems(a.scope, work.id))[0].catalog_id, local, 'ordinary crew item edits retain their source');
  const crew = (await q('INSERT INTO field_crews (workspace_id,project_id,name) VALUES (?,?,?)', [a.workspaceId, a.project, 'Roof crew'])).insertId;
  await wo.updateWorkOrder(a.scope, { id: work.id, crew_id: crew });
  const [link] = await q('SELECT catalog_item_id, catalog_source FROM crm_document_lines WHERE document_id=?', [doc.id]);
  assert.deepEqual([Number(link.catalog_item_id), link.catalog_source], [local, 'field']);
  const legacy = (await a.convert('estimate', randomUUID(), a.order)).json().result;
  assert.equal(Number((await q('SELECT catalog_item_id FROM crm_document_lines WHERE document_id=?', [legacy.id]))[0].catalog_item_id), local);
  await addItem('Trim with duplicate SKU', 'F-9', east);
  const ambiguous = await a.convert('invoice', randomUUID(), a.order);
  assert.equal(ambiguous.statusCode, 409, ambiguous.body);
  const empty = await wo.createWorkOrder(a.scope, { job_id: a.job, title: 'New crew work' });
  await assert.rejects(wo.importItems(a.scope, { id: empty.id, from: 'order', source_id: a.order }), /cannot be identified/i);
  assert.equal((await wo.listItems(a.scope, empty.id)).length, 0);
  assert.equal((await q('SELECT qty FROM field_material_order_lines WHERE order_id=?', [a.order]))[0].qty, '2.125');
  await q('UPDATE field_jobs SET location_id=? WHERE id=?', [east, a.job]);
  assert.equal((await a.convert('work_order', randomUUID(), copy.id)).statusCode, 400);
  await assert.rejects(wo.setWorkOrderStatus(a.scope, { id: work.id, status: 'dispatched' }), /office/i);
  await assert.rejects(wo.sendWorkOrder(a.scope, { id: work.id }), /office/i);
  await assert.rejects(finalize(a.scope, { document_id: doc.id }), /office/i);
  assert.equal((await q('SELECT status FROM crm_documents WHERE id=?', [doc.id]))[0].status, 'draft');
});
