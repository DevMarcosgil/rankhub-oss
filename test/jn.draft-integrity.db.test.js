// JN-072 uses two independent ID sequences. The typed proposal path must never
// affect the estimate or invoice sharing its numeric ID.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createProposal, readProposal } = await import('../src/field/proposals.js');

let app, scope, browser, url;
before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', workspaceName: 'Integrity', email: 'price@example.com', password: 'testonly-long' });
  const project = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId,'Brand','brand.example']);
  scope = { workspaceId, userId, projectId: project.insertId };
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now()+3600000 }) });
  url = '/field/proposal/override-total?project=' + scope.projectId;
});
after(async () => { await app?.close(); await closePool(); });

async function draft(kind = 'estimate', id = null, quantity = 1) {
  const doc = await q(`INSERT INTO crm_documents (id,workspace_id,project_id,contact_id,kind,total_cents,subtotal_cents,public_token)
    VALUES (?,?,?,1,?,1000,1000,REPLACE(UUID(),'-',''))`, [id, scope.workspaceId, scope.projectId, kind]);
  const documentId = id || doc.insertId;
  await q(`INSERT INTO crm_document_lines(workspace_id,project_id,document_id,position,description,quantity_milli,unit_price_cents,line_total_cents)
    VALUES(?,?,?,0,'Labor',?,?,1000)`, [scope.workspaceId,scope.projectId,documentId,quantity*1000,1000/quantity]);
  return { document_kind: kind, document_id: documentId, target_total_dollars: '12.34', revision: 1 };
}
const read = row => one(`SELECT d.subtotal_cents,d.total_cents,d.revision,l.line_total_cents,l.unit_price_cents
  FROM crm_documents d JOIN crm_document_lines l ON l.document_id=d.id WHERE d.id=?`, [row.document_id]);
const audits = row => q('SELECT * FROM field_estimate_price_overrides WHERE workspace_id=? AND project_id=? AND document_id=? AND document_kind=?',
  [scope.workspaceId,scope.projectId,row.document_id,row.document_kind]);
const post = row => browser.post(url, row, { referer:'http://localhost/field/proposal' });
const failed = r => (r.headers.location || '').includes('jn_error=');

test('same revision submitted twice can commit only once, with matching cents, subtotal and audit', async () => {
  const row = await draft();
  const responses = await Promise.all([post(row),post(row)]);
  assert.deepEqual(responses.map(r => r.statusCode), [303,303]);
  assert.equal(responses.filter(failed).length, 1);
  const doc = await read(row);
  assert.equal(doc.revision, 2);
  for (const key of ['total_cents','subtotal_cents','line_total_cents','unit_price_cents']) assert.equal(Number(doc[key]), 1234);
  const entries = await audits(row);
  assert.equal(entries.length, 1);
  assert.equal(Number(entries[0].previous_total_cents), 1000);
  assert.equal(Number(entries[0].target_total_cents), 1234);
});

test('invalid or stale submissions leave the entire draft intact', async () => {
  const row = await draft();
  const before = await read(row);
  for (const patch of [
    { revision: 2 }, { revision: '' }, { document_kind: '' }, { document_kind: 'invoice' },
    { target_total_dollars: '' }, { target_total_dollars: '5.123' }, { target_total_dollars: '1e2' },
  ]) assert.ok(failed(await post({ ...row, ...patch })), JSON.stringify(patch));
  assert.deepEqual(await read(row),before);
  assert.equal((await audits(row)).length, 0);
});

test('a tax or unit-price rounding mismatch rolls back every write', async () => {
  const row = await draft('estimate', null, 2);
  const before = await read(row);
  assert.ok(failed(await post({ ...row, target_total_dollars:'12.35' })));
  await q('UPDATE crm_documents SET tax_rate_bp=500 WHERE id=?', [row.document_id]);
  assert.ok(failed(await post(row)));
  assert.deepEqual(await read(row), before);
  assert.equal((await audits(row)).length, 0);
});

test('issued and paid invoices are immutable, plain draft invoices report their own kind', async () => {
  const row = await draft('invoice');
  const before = await read(row);
  await q("UPDATE crm_documents SET status='sent' WHERE id=?", [row.document_id]);
  assert.ok(failed(await post(row)));
  await q("UPDATE crm_documents SET status='draft',paid_cents=100 WHERE id=?", [row.document_id]);
  assert.ok(failed(await post(row)));
  assert.deepEqual(await read(row),before);
  await q('UPDATE crm_documents SET paid_cents=0 WHERE id=?', [row.document_id]);
  assert.ok(!failed(await post(row)));
  assert.equal(Number((await read(row)).subtotal_cents), 1234);
  assert.ok(await one("SELECT id FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='invoice.price_override' AND entity_id=?", [scope.workspaceId,scope.projectId,row.document_id]));
});

test('proposal form targets the selected option and its revision despite an unrelated estimate with the same ID', async () => {
  const fixture = await seedRoofr({ ...scope, must: async (tool,payload) => {
    const r = await browser.post('/field/' + tool + '?format=json&project=' + scope.projectId, payload);
    assert.equal(r.statusCode,200);
    return r.json().result;
  } });
  const made = await createProposal(scope, { job_id: fixture.job.id, template_id: fixture.template_id, measure_id: fixture.measure_id });
  const old = await readProposal(scope, made.id);
  const collision = 1000000 + made.id;
  await q('UPDATE field_proposals SET id=? WHERE id=?', [collision,made.id]);
  const estimate = await draft('estimate', collision);
  const untouched = await read(estimate);
  const page = await browser.get('/field/proposal?project=' + scope.projectId + '&id=' + collision);
  assert.equal(page.statusCode, 200);
  const form = page.body.match(/data-jn-override-total[\s\S]*?<\/form>/)?.[0] || '';
  assert.match(form, /name="document_kind" value="proposal"/);
  assert.match(form, /name="revision" value="1"/);
  assert.match(form, /name="option_key"/);
  const row = { ...estimate, document_kind: 'proposal', option_key: 'better', target_total_dollars:'18000.58' };
  const response = await post(row);
  assert.equal(response.statusCode,303);
  assert.ok(!failed(response), response.headers.location);
  const next = await readProposal(scope,collision);
  assert.equal(next.options[0].total_cents,old.options[0].total_cents);
  assert.equal(next.options[1].total_cents,1800058);
  assert.equal(next.revision,old.revision+1);
  assert.ok(failed(await post(row)));
  assert.deepEqual(await read(estimate),untouched);
  assert.equal((await audits(estimate)).length,0);
  const records = await audits(row);
  assert.equal(records.length,1);
  assert.equal(Number(records[0].previous_total_cents),old.options[1].total_cents);
  assert.equal(Number(records[0].target_total_cents),1800058);
  assert.equal(Number(records[0].rebalanced_lines_count),0);
  await q("UPDATE crm_documents SET status='sent' WHERE id=?", [old.document_id]);
  assert.ok(failed(await post({ ...row, revision: next.revision, target_total_dollars: '18042' })));
  assert.equal((await readProposal(scope,collision)).revision,next.revision);
  assert.equal((await audits(row)).length, 1);
});

test('no fallback to the first project, a sibling project or another tenant', async () => {
  const row = await draft();
  const before = await read(row);
  const path = '/field/proposal/override-total';
  const sibling = await q('INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,?)', [scope.workspaceId,'Sibling','other.example']);
  const other = await createWorkspaceWithOwner({ plan:'pro', email:'foreign@example.com', password:'testonly-long', workspaceName:'Other' });
  const foreign = await q('INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,?)', [other.workspaceId,'Other','another.example']);
  for (const extra of ['', '?project=invalid', '?project=' + foreign.insertId]) {
    const r = await browser.post(path + extra, row);
    assert.ok([400,404].includes(r.statusCode), extra);
  }
  const response = await browser.post(path + '?project=' + sibling.insertId,row);
  assert.ok(failed(response));
  assert.deepEqual(await read(row),before);
});

test('very small targets distribute cents without a negative line', async () => {
  const row = await draft();
  await q('UPDATE crm_document_lines SET line_total_cents=1, unit_price_cents=1 WHERE document_id=?', [row.document_id]);
  for (let i=1;i<8;i++) await q(`INSERT INTO crm_document_lines(workspace_id,project_id,document_id,position,description,quantity_milli,unit_price_cents,line_total_cents)
    VALUES(?,?,?,?,'Material',1000,1,1)`, [scope.workspaceId,scope.projectId,row.document_id,i]);
  await q('UPDATE crm_documents SET subtotal_cents=8,total_cents=8 WHERE id=?', [row.document_id]);
  const r = await post({ ...row, target_total_dollars:'0.04' });
  assert.ok(!failed(r));
  const lines = await q('SELECT line_total_cents FROM crm_document_lines WHERE document_id=? ORDER BY position', [row.document_id]);
  assert.deepEqual(lines.map(l => Number(l.line_total_cents)), [1,1,1,1,0,0,0,0]);
});

test('the CRM editor posts an explicit kind and revision only for editable drafts', async () => {
  const contact = await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Draft tester')", [scope.workspaceId,scope.projectId]);
  const row = await draft();
  await q("UPDATE crm_documents SET contact_id=? WHERE id=?", [contact.insertId,row.document_id]);
  const page = '/crm/payments?project=' + scope.projectId + '&tab=estimates&doc=' + row.document_id;
  const first = await browser.get(page);
  assert.equal(first.statusCode, 200);
  const form = first.body.match(/data-jn-document-total[\s\S]*?<\/form>/)?.[0] || '';
  assert.match(form, /name="document_kind" value="estimate"/);
  assert.match(form, /name="revision" value="1"/);
  await q("UPDATE crm_documents SET status='sent' WHERE id=?", [row.document_id]);
  assert.doesNotMatch((await browser.get(page)).body, /data-jn-document-total/);
});
