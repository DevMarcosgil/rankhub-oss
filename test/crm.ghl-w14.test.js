// test/crm.ghl-w14.test.js — GHL parity W1.4: mapped contact and deal import (GHL-081, GHL-082, D-A1-073, D-A1-054, D-A1-058, GHL-30, D-A6-105),
// company from the email website (D-A1-006), custom field rules, folders and bulk (D-A1-016, F-064), the company / record side panel
// (D-A1-026, 027, 028) and object names (D-A1-036). Every new read and write is tested for another workspace and another project, and the
// permission rules (view-only pipelines, members) are tested on the function that does the work.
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
const imp = await import('../src/crm/import-w14.js');
const fw = await import('../src/crm/fields-w14.js');
const pn = await import('../src/crm/panel-w14.js');
const auto = await import('../src/crm/auto-company.js');
const pw = await import('../src/crm/pipelines-w13.js');
const { visibleKeys } = await import('../src/crm/field-rules.js');
const { config } = await import('../src/config.js');
const { saveActivityRule } = await import('../src/crm/records-w16.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS w14') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w14owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w14${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, workspaceId, projectId, scope };
}
async function member(t, role = 'member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w14m${seq}@example.com`, 'Morgan Member', hashPassword('longenough123'), role])).insertId);
  return { id, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role }, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const second = async (t, name = 'Second') => Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, name, `${name.toLowerCase()}${++seq}.example`])).insertId);
const CT = (t, extra = '') => `/crm/contacts?format=json&project=${t.projectId}${extra}`;
const CO = (t, extra = '') => `/crm/companies?format=json&project=${t.projectId}${extra}`;
const CF = (t, extra = '') => `/crm/custom-fields?format=json&project=${t.projectId}${extra}`;
const post = async (t, url, body) => { const r = await t.b.post(url, body); return { status: r.statusCode, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })(), body: r.body }; };
async function stagesOf(t) { const pid = await crm.ensurePipeline(t.scope); return { pid, stages: await q('SELECT id, name, kind FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [t.workspaceId, pid]) }; }
async function run(scope, csv, opts = {}) { const pv = await imp.previewImport(scope, { csv, ...opts }); const res = await imp.applyImport(scope, { batch_id: pv.id, confirm: '1' }); return { pv, res }; }

test('D-A3-099: company note search can isolate direct or associated notes', async task => {
  const original = config.crm.companyNoteSources;
  task.after(() => { config.crm.companyNoteSources = original; });
  config.crm.companyNoteSources = true;
  const t = await workspace();
  const company = await depth.createCompany(t.scope, { name: 'Note Company' });
  const elsewhere = await depth.createCompany(t.scope, { name: 'Other Company' });
  const contact = await crm.createContactTx(t.scope, { name: 'Contact Note' });
  await q('UPDATE crm_contacts SET company_id=? WHERE id=? AND workspace_id=? AND project_id=?', [company.id, contact.id, t.workspaceId, t.projectId]);
  await saveActivityRule(t.scope, { kind: 'note', target: 'company' });
  await crm.addNote(t.scope, { contact_id: contact.id, body: 'Roof inspection from contact' });
  await crm.addNote(t.scope, { contact_id: contact.id, body: 'Private company concern', is_private: '1' });
  await pn.addPanelNote(t.scope, { kind: 'company', id: company.id, body: 'Roof inspection from company' });
  await pn.addPanelNote(t.scope, { kind: 'company', id: elsewhere.id, body: 'Roof inspection from elsewhere' });

  const query = `&company=${company.id}&ptab=notes&notes_search=Roof`;
  const getPanel = async filter => JSON.parse((await t.b.get(CO(t, `${query}&notes_source=${filter}`))).body).extra.panel;
  assert.deepEqual((await getPanel('associated')).notes.map(n => n.body), ['Roof inspection from contact']);
  assert.deepEqual((await getPanel('company')).notes.map(n => n.body), ['Roof inspection from company']);
  assert.equal((await getPanel('bad-option')).notes.length, 2);
  const html = await t.b.get(`/crm/companies?project=${t.projectId}${query}&notes_source=associated`);
  assert.match(html.body, /name="notes_source"/);
  assert.match(html.body, /value="associated" selected/);
  assert.doesNotMatch(html.body, /Roof inspection from company|Private company concern|Roof inspection from elsewhere/);

  config.crm.companyNoteSources = false;
  assert.equal((await getPanel('associated')).notes.length, 2);
  const offPage = await t.b.get(`/crm/companies?project=${t.projectId}${query}&notes_source=associated`);
  assert.doesNotMatch(offPage.body, /name="notes_source"/);
});

// ================= import =================
test('GHL-081: columns are matched by heading or by the person\'s mapping; first and last name, tags, address, custom field, other emails all land', async () => {
  const t = await workspace();
  await depth.createField(t.scope, { object_type: 'contact', label: 'Roof type', field_type: 'text' });
  const csv = 'Given Name,Surname,E-mail,Cell,Org,Labels,Street,Town,ST,ZIP,Roof type\nAnn,Import,ann@rankhub-fixtures.com,859-555-0101,Acme,"vip; roofing",12 Main St,Richmond,KY,40475,Metal\n';
  const pv = await imp.previewImport(t.scope, { csv, mapping: { first_name: 'Given Name', last_name: 'Surname', email: 'E-mail', phone: 'Cell', company: 'Org', tags: 'Labels', address_line1: 'Street', city: 'Town', state: 'ST', postal: 'ZIP' } });
  assert.equal(pv.counts.create, 1); assert.equal(pv.mapped.first_name, 'given name'); assert.equal(pv.mapped['cf:roof_type'], 'roof type');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=?', [t.projectId]))[0].n, 0, 'preview saves nothing');
  const res = await imp.applyImport(t.scope, { batch_id: pv.id, confirm: '1' });
  assert.equal(res.created, 1);
  const c = (await q("SELECT * FROM crm_contacts WHERE email='ann@rankhub-fixtures.com'"))[0];
  assert.equal(c.name, 'Ann Import'); assert.equal(c.phone, '859-555-0101'); assert.equal(c.company, 'Acme'); assert.equal(c.city, 'Richmond'); assert.equal(c.state, 'KY'); assert.equal(c.postal, '40475'); assert.equal(c.address_line1, '12 Main St');
  assert.deepEqual((await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? ORDER BY tag', [c.id])).map(r => r.tag), ['roofing', 'vip']);
  assert.equal((await q("SELECT v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND f.field_key='roof_type'", [c.id]))[0].value_text, 'Metal');
  assert.deepEqual(await imp.applyImport(t.scope, { batch_id: pv.id, confirm: '1' }), res, 'apply runs once and replays');
  await assert.rejects(() => imp.applyImport(t.scope, { batch_id: pv.id }), /Confirm/);
  // a heading that is not there is refused, not guessed
  await assert.rejects(() => imp.previewImport(t.scope, { csv: 'a,b\n1,2\n', mapping: { email: 'nope' } }), /no column/);
  // larger than the old 1,000-row limit
  const big = ['name,email', ...Array.from({ length: 1500 }, (_, i) => `P${i},p${i}@example.com`)].join('\n');
  assert.equal((await imp.previewImport(t.scope, { csv: big, mode: 'create' })).counts.create, 1500);
});

test('GHL-081 / update mode: update only, create and update, and a blank cell changes nothing unless the empty-value rule is on', async () => {
  const t = await workspace();
  await crm.createContactTx(t.scope, { name: 'Bob Old', email: 'bob@rankhub-fixtures.com', phone: '111', company: 'Old Co' });
  const csv = 'name,email,phone,company\nBob New,bob@rankhub-fixtures.com,,New Co\nNo One,noone@rankhub-fixtures.com,5,X\n';
  const p1 = await imp.previewImport(t.scope, { csv, mode: 'update' });
  assert.equal(p1.counts.update, 1); assert.equal(p1.counts.skipped, 1);
  await imp.applyImport(t.scope, { batch_id: p1.id, confirm: '1' });
  let b = (await q("SELECT * FROM crm_contacts WHERE email='bob@rankhub-fixtures.com'"))[0];
  assert.equal(b.name, 'Bob New'); assert.equal(b.company, 'New Co'); assert.equal(b.phone, '111', 'blank phone changed nothing');
  const p2 = await imp.previewImport(t.scope, { csv, mode: 'create_update', update_empty: '1' });
  assert.equal(p2.counts.update, 1); assert.equal(p2.counts.create, 1);
  await imp.applyImport(t.scope, { batch_id: p2.id, confirm: '1' });
  b = (await q("SELECT * FROM crm_contacts WHERE email='bob@rankhub-fixtures.com'"))[0];
  assert.equal(b.phone, '', 'with the empty-value rule on a blank cell clears it');
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_contacts WHERE email='noone@rankhub-fixtures.com'"))[0].n, 1);
});

test('D-A6-105: a HubSpot, Keap, Mailchimp or Salesforce export file maps by its usual headings (files only)', async () => {
  const t = await workspace();
  const hub = await imp.previewImport(t.scope, { source: 'hubspot', csv: 'First Name,Last Name,Email,Phone Number,Company Name,Deal Name,Deal Stage,Amount\nHal,Spot,hal@rankhub-fixtures.com,5,HubCo,Big roof,,2500\n' });
  assert.equal(hub.counts.create, 1); assert.equal(hub.mapped.deal_title, 'deal name'); assert.equal(hub.mapped.company, 'company name');
  const sf = await imp.previewImport(t.scope, { source: 'salesforce', csv: 'First Name,Last Name,Email,Account Name,Mailing City,Mailing State/Province\nSal,Force,sal@rankhub-fixtures.com,SfCo,Lexington,KY\n' });
  assert.equal(sf.mapped.city, 'mailing city'); assert.equal(sf.counts.create, 1);
  const mc = await imp.previewImport(t.scope, { source: 'mailchimp', csv: 'Email Address,First Name,Last Name,Tags\nmc@rankhub-fixtures.com,Mia,Chimp,"a,b"\n' });
  assert.equal(mc.mapped.email, 'email address'); assert.equal(mc.counts.create, 1);
  const kp = await imp.previewImport(t.scope, { source: 'keap', csv: 'First Name,Last Name,Email,Phone 1,Zip Code\nKen,Keap,ken@rankhub-fixtures.com,5,40475\n' });
  assert.equal(kp.mapped.phone, 'phone 1'); assert.equal(kp.mapped.postal, 'zip code');
  assert.deepEqual(Object.keys(imp.PRESETS).sort(), ['csv', 'hubspot', 'keap', 'mailchimp', 'salesforce']);
});

test('GHL-082: one CSV makes the contact and its deal in the named pipeline and stage; deals-only finds the contact; update by deal id; empty-value rule (D-A1-073)', async () => {
  const t = await workspace();
  const { pid, stages } = await stagesOf(t);
  const stageName = stages[1].name;
  const { res } = await run(t.scope, `name,email,deal name,pipeline,stage,amount,close date\nCara Deal,cara@rankhub-fixtures.com,Cara roof,,${stageName},"$2,500.50",2026-12-15\n`);
  assert.equal(res.created, 1); assert.equal(res.deals_created, 1);
  const d = (await q("SELECT o.*, c.email FROM crm_opportunities o JOIN crm_contacts c ON c.id=o.contact_id WHERE o.title='Cara roof'"))[0];
  assert.equal(Number(d.amount_cents), 250050); assert.equal(Number(d.stage_id), Number(stages[1].id)); assert.equal(d.close_date.toISOString().slice(0, 10), '2026-12-15');
  // deals only: find the contact by email, a second deal
  const r2 = await run(t.scope, 'email,opportunity name,stage,value\ncara@rankhub-fixtures.com,Second job,' + stages[0].name + ',900\nnobody@rankhub-fixtures.com,Ghost job,,5\n', { kind: 'deals' });
  assert.equal(r2.pv.counts.create, 1); assert.equal(r2.pv.counts.rejected, 1); assert.equal(r2.pv.errors[0].code, 'E_CONTACT_NOT_FOUND');
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?", [t.projectId]))[0].n, 2);
  // update by deal id: the value changes, a blank value changes nothing, then clears under the rule
  const dealId = d.id;
  await run(t.scope, `deal id,email,opportunity name,value\n${dealId},cara@rankhub-fixtures.com,Cara roof,3000\n`, { kind: 'deals', mode: 'update' });
  assert.equal(Number((await q('SELECT amount_cents FROM crm_opportunities WHERE id=?', [dealId]))[0].amount_cents), 300000);
  await run(t.scope, `deal id,email,opportunity name,value\n${dealId},cara@rankhub-fixtures.com,Cara roof,\n`, { kind: 'deals', mode: 'update' });
  assert.equal(Number((await q('SELECT amount_cents FROM crm_opportunities WHERE id=?', [dealId]))[0].amount_cents), 300000, 'blank keeps the value');
  await run(t.scope, `deal id,email,opportunity name,value\n${dealId},cara@rankhub-fixtures.com,Cara roof,\n`, { kind: 'deals', mode: 'update', update_empty: '1' });
  assert.equal(Number((await q('SELECT amount_cents FROM crm_opportunities WHERE id=?', [dealId]))[0].amount_cents), 0, 'empty-value rule clears it');
  // create-only mode keeps a deal that exists; an unknown pipeline or stage is rejected with its code
  const r3 = await imp.previewImport(t.scope, { kind: 'deals', mode: 'create', csv: 'email,deal name,pipeline\ncara@rankhub-fixtures.com,Cara roof,\ncara@rankhub-fixtures.com,Third,Nope pipeline\n' });
  assert.equal(r3.counts.duplicate, 1); assert.ok(r3.errors.some(e => e.code === 'E_PIPELINE_UNKNOWN'));
  const r4 = await imp.previewImport(t.scope, { kind: 'deals', csv: 'email,deal name,stage\ncara@rankhub-fixtures.com,Fourth,No such stage\n' });
  assert.equal(r4.errors[0].code, 'E_STAGE_UNKNOWN');
  // isolation: another workspace and another project of this workspace do not match these contacts or deals
  const o = await workspace('Other');
  assert.equal((await imp.previewImport(o.scope, { kind: 'deals', csv: 'email,deal name\ncara@rankhub-fixtures.com,X\n' })).errors[0].code, 'E_CONTACT_NOT_FOUND');
  const p2 = await second(t);
  assert.equal((await imp.previewImport({ ...t.scope, projectId: p2 }, { kind: 'deals', csv: `deal id,email,deal name\n${dealId},cara@rankhub-fixtures.com,X\n`, mode: 'update' })).errors.length, 1);
  assert.ok(pid);
});

test('D-A1-054 / D-A1-058: the address check runs on each row and the error list downloads with codes', async () => {
  const t = await workspace();
  const csv = 'name,email\nA,a@gmial.com\nB,b@mailinator.com\nC,c@rankhub-fixtures.com\nD,not-an-email\nE,\n';
  const flag = await imp.previewImport(t.scope, { csv, verify_emails: 'flag' });
  assert.equal(flag.warnings.length, 2, 'typo and throwaway flagged but kept'); assert.equal(flag.counts.create, 4); assert.equal(flag.counts.rejected, 1);
  const rej = await imp.previewImport(t.scope, { csv, verify_emails: 'reject' });
  assert.equal(rej.counts.rejected, 3); assert.deepEqual(rej.errors.map(e => e.code).sort(), ['E_EMAIL_INVALID', 'E_EMAIL_UNVERIFIED', 'E_EMAIL_UNVERIFIED']);
  const off = await imp.previewImport(t.scope, { csv });
  assert.equal(off.warnings.length, 0); assert.equal(off.counts.create, 4);
  const rep = await imp.errorReport(t.scope, rej.id);
  assert.match(rep.csv.split('\r\n')[0], /"row","code","message","name","email"/); assert.equal(rep.count, 3); assert.match(rep.csv, /E_EMAIL_UNVERIFIED/);
  // the download route, the page link and tenant isolation
  const r = await t.b.get(`/crm/export/import-errors.csv?project=${t.projectId}&batch=${rej.id}`);
  assert.equal(r.statusCode, 200); assert.match(r.headers['content-type'], /text\/csv/); assert.match(r.body, /E_EMAIL_INVALID/);
  const o = await workspace('Other');
  assert.equal((await o.b.get(`/crm/export/import-errors.csv?project=${o.projectId}&batch=${rej.id}`)).statusCode, 404);
  const pOther = await second(t);
  await assert.rejects(() => imp.errorReport({ ...t.scope, projectId: pOther }, rej.id), /not found/);
  const page = await t.b.get(`/crm/contacts?project=${t.projectId}&import=1`);
  assert.match(page.body, /data-import14/);
});

test('GHL-30: the import history lists past imports of this project only, with kind, source, rows, status and result', async () => {
  const t = await workspace();
  await run(t.scope, 'name,email\nH1,h1@rankhub-fixtures.com\n', { filename: 'first.csv' });
  await imp.previewImport(t.scope, { csv: 'name,email\nH2,h2@rankhub-fixtures.com\n', source: 'hubspot' });
  const h = await imp.listImports(t.scope);
  assert.equal(h.length, 2); assert.equal(h[0].source, 'hubspot'); assert.equal(h[0].status, 'preview'); assert.equal(h[1].status, 'applied'); assert.equal(h[1].filename, 'first.csv'); assert.equal(h[1].rows, 1); assert.equal(h[1].result.created, 1);
  const cw = await import('../src/crm/companies-w13.js');
  await cw.previewCompanyImport(t.scope, { csv: 'name\nCo\n' });
  assert.equal((await imp.listImports(t.scope))[0].kind, 'companies');
  const page = await post(t, CT(t, '&tab=imports'), {}); // GET-like read through the json view
  const read = JSON.parse((await t.b.get(CT(t, '&tab=imports'))).body);
  assert.equal(read.extra.imports.length, 3); assert.equal(page.status === 200 || page.status === 400, true);
  assert.match((await t.b.get(`/crm/contacts?project=${t.projectId}&tab=imports`)).body, /data-import-history/);
  const o = await workspace('Other'); assert.equal((await imp.listImports(o.scope)).length, 0);
  assert.equal((await imp.listImports({ ...t.scope, projectId: await second(t) })).length, 0);
  const m = await member(t);
  assert.ok(m.scope);
});

test('pipeline access: a view-only login cannot create, move into or update a deal by import (E_PIPELINE_ACCESS, E_DEAL_NOT_ALLOWED)', async () => {
  const t = await workspace();
  const m = await member(t);
  const { pid, stages } = await stagesOf(t);
  await crm.createContactTx(t.scope, { name: 'Vera View', email: 'vera@rankhub-fixtures.com' });
  const existing = await crm.createOpportunityTx(t.scope, { contact_id: (await q("SELECT id FROM crm_contacts WHERE email='vera@rankhub-fixtures.com'"))[0].id, stage_id: stages[0].id, title: 'Existing job', amount_cents: 100 });
  await pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'all', default_level: 'view', users: [] });
  // create
  const c = await imp.previewImport(m.scope, { kind: 'deals', csv: 'email,deal name\nvera@rankhub-fixtures.com,New job\n' });
  assert.equal(c.errors[0].code, 'E_PIPELINE_ACCESS'); assert.equal(c.counts.rejected, 1);
  // move into (a stage name on an existing deal)
  const mv = await imp.previewImport(m.scope, { kind: 'deals', mode: 'update', csv: `deal id,email,stage\n${existing.id},vera@rankhub-fixtures.com,${stages[2].name}\n` });
  assert.equal(mv.errors[0].code, 'E_DEAL_NOT_ALLOWED');
  // update
  const up = await imp.previewImport(m.scope, { kind: 'deals', mode: 'update', csv: `deal id,email,value\n${existing.id},vera@rankhub-fixtures.com,999\n` });
  assert.equal(up.errors[0].code, 'E_DEAL_NOT_ALLOWED');
  // contacts + deals on one row
  const both = await imp.previewImport(m.scope, { csv: 'name,email,deal name\nNew Person,np@rankhub-fixtures.com,Job\n' });
  assert.equal(both.errors[0].code, 'E_PIPELINE_ACCESS');
  // applying a batch the owner made cannot be used to get past the check: the apply plans again as the caller
  const own = await imp.previewImport(t.scope, { kind: 'deals', csv: 'email,deal name\nvera@rankhub-fixtures.com,Owner job\n' });
  assert.equal(own.counts.create, 1);
  const applied = await imp.applyImport(m.scope, { batch_id: own.id, confirm: '1' }).catch(e => e);
  assert.ok(applied instanceof Error || applied.deals_created === 0, 'a view-only login creates no deal');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [t.projectId]))[0].n, 1);
  // with edit access the same import works
  await pw.savePipelineAccess(t.scope, { pipeline_id: pid, share_mode: 'all', default_level: 'view', users: [{ user_id: m.id, level: 'edit' }] });
  const okc = await imp.previewImport(m.scope, { kind: 'deals', csv: 'email,deal name\nvera@rankhub-fixtures.com,Allowed job\n' });
  assert.equal(okc.counts.create, 1);
  // the owner is not limited
  assert.equal((await imp.previewImport(t.scope, { kind: 'deals', csv: 'email,deal name\nvera@rankhub-fixtures.com,Boss job\n' })).counts.create, 1);
});

test('the import actions work from the page tool and need a signed-in writer; another workspace cannot apply a batch', async () => {
  const t = await workspace();
  const pv = await post(t, CT(t), { action: 'import-preview', csv: 'name,email\nPage,page@rankhub-fixtures.com\n', source: 'hubspot', mode: 'create' });
  assert.equal(pv.status, 200); assert.equal(pv.json.result.counts.create, 1); assert.equal(pv.json.result.source, 'hubspot');
  const o = await workspace('Other');
  assert.equal((await post(o, CT(o), { action: 'import-apply', batch_id: pv.json.result.id, confirm: '1' })).status, 404);
  assert.equal((await post(t, CT(t), { action: 'import-apply', batch_id: pv.json.result.id, confirm: '1' })).json.result.created, 1);
});

// ================= company from the email website =================
test('D-A1-006: a work email finds or makes its company; free-mail and excluded domains never do; off by default; owner or admin switches it', async () => {
  const t = await workspace();
  const a = await crm.createContactTx(t.scope, { name: 'Off', email: 'off@acme-roofing.example' });
  assert.equal(a.company_id, null, 'off by default');
  const m = await member(t);
  await assert.rejects(() => imp.saveAutoCompany(m.scope, { on: '1' }), /owner or admin/);
  assert.equal((await post(m, CT(t), { action: 'save-auto-company', on: '1' })).status, 403);
  await imp.saveAutoCompany(t.scope, { on: '1', exclude: 'skip.example\nother.example' });
  const c1 = await crm.createContactTx(t.scope, { name: 'One', email: 'one@acme-roofing.example' });
  const co = (await q("SELECT * FROM crm_companies WHERE project_id=? AND domain='acme-roofing.example'", [t.projectId]));
  assert.equal(co.length, 1); assert.equal(co[0].name, 'Acme Roofing'); assert.equal(Number(c1.company_id), Number(co[0].id));
  const c2 = await crm.createContactTx(t.scope, { name: 'Two', email: 'two@www.acme-roofing.example' });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_companies WHERE project_id=?', [t.projectId]))[0].n, 1, 'www. is the same website');
  assert.equal(Number(c2.company_id), Number(c1.company_id));
  const g = await crm.createContactTx(t.scope, { name: 'Free', email: 'someone@gmail.com' });
  const x = await crm.createContactTx(t.scope, { name: 'Excluded', email: 'someone@skip.example' });
  assert.equal(g.company_id, null); assert.equal(x.company_id, null);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_companies WHERE domain IN ('gmail.com','skip.example')"))[0].n, 0);
  // an existing company with that website (any spelling) is reused, never doubled
  await depth.createCompany(t.scope, { name: 'Zed Corp', domain: 'https://www.zed.example/about' });
  const z = await crm.createContactTx(t.scope, { name: 'Zed', email: 'z@zed.example' });
  assert.equal((await q("SELECT name FROM crm_companies WHERE id=?", [z.company_id]))[0].name, 'Zed Corp');
  // a company in another project or workspace is never matched
  const p2 = await second(t); const s2 = { ...t.scope, projectId: p2 };
  await auto.saveSetting(s2, { on: true });
  const o = await crm.createContactTx(s2, { name: 'Other', email: 'o@zed.example' });
  assert.notEqual(Number(o.company_id), Number(z.company_id));
  const other = await workspace('Other'); const oc = await crm.createContactTx(other.scope, { name: 'Elsewhere', email: 'e@zed.example' });
  assert.equal(oc.company_id, null, 'its own workspace has the setting off');
  // the import switch: per import, over the setting
  await imp.saveAutoCompany(t.scope, { on: '' });
  const r1 = await run(t.scope, 'name,email\nImp,imp@newco-roofing.com\n', { auto_company: '1' });
  assert.equal(r1.res.companies_created, 1);
  const r2 = await run(t.scope, 'name,email\nImp2,imp2@newco2-roofing.com\n', { mode: 'create' });
  assert.equal(r2.res.companies_created, 0);
  // a changed email on a contact with no company
  await imp.saveAutoCompany(t.scope, { on: '1' });
  const u = await crm.createContactTx(t.scope, { name: 'Later' });
  await crm.updateContact(t.scope, { contact_id: u.id, revision: u.revision, name: 'Later', email: 'l@later-roofing.com' });
  assert.ok((await q('SELECT company_id FROM crm_contacts WHERE id=?', [u.id]))[0].company_id);
});

// ================= custom fields =================
test('D-A1-016: a field can wait on several conditions joined by AND or OR, and on its folder\'s rule; hidden fields are neither required nor kept', async () => {
  const t = await workspace();
  const mk = async (label, type, extra = {}) => (await depth.createField(t.scope, { object_type: 'contact', label, field_type: type, ...extra })).field_key;
  const kind = await mk('Kind', 'select', { options: 'Roof, Gutter' });
  const rush = await mk('Rush', 'checkbox');
  const target = await mk('Details', 'text', { required: '1' });
  const row = await q('SELECT id FROM crm_custom_fields WHERE field_key=? AND project_id=?', [target, t.projectId]);
  const c = await crm.createContactTx(t.scope, { name: 'Rule' });
  // AND
  await fw.saveFieldRules(t.scope, { field_id: row[0].id, mode: 'and', rules: [{ field: kind, value: 'Roof' }, { field: rush, value: '1' }] });
  let fields = await depth.listFields(t.scope, 'contact');
  assert.equal(visibleKeys(fields, { [kind]: 'Roof', [rush]: '1' }).has(target), true);
  assert.equal(visibleKeys(fields, { [kind]: 'Roof', [rush]: '0' }).has(target), false);
  // OR
  await fw.saveFieldRules(t.scope, { field_id: row[0].id, mode: 'or', rules: [{ field: kind, value: 'Roof' }, { field: rush, value: '1' }] });
  fields = await depth.listFields(t.scope, 'contact');
  assert.equal(visibleKeys(fields, { [kind]: 'Gutter', [rush]: '1' }).has(target), true);
  assert.equal(visibleKeys(fields, { [kind]: 'Gutter', [rush]: '0' }).has(target), false);
  // saving: hidden = not required; shown + empty = required
  await depth.saveFieldValues(t.scope, { object_type: 'contact', record_id: c.id, values: { [kind]: 'Gutter', [target]: '' } });
  await assert.rejects(() => depth.saveFieldValues(t.scope, { object_type: 'contact', record_id: c.id, values: { [kind]: 'Roof', [target]: '' } }), /required/);
  // the form shows the rule to the browser
  const html = (await t.b.get(`/crm/contacts?project=${t.projectId}&contact=${c.id}`)).body;
  assert.match(html, /data-cf-rules/);
  // folder rule on top
  const fo = await fw.saveFolder(t.scope, { object_type: 'contact', name: 'Roof details', mode: 'and', rules: [{ field: rush, value: '1' }] });
  await fw.bulkFields(t.scope, { op: 'move', ids: [row[0].id], folder_id: fo.id });
  fields = await depth.listFields(t.scope, 'contact');
  assert.equal(fields.find(f => f.field_key === target).folder_name, 'Roof details');
  assert.equal(visibleKeys(fields, { [kind]: 'Roof', [rush]: '0' }).has(target), false, 'own rule holds but the folder rule does not');
  assert.equal(visibleKeys(fields, { [kind]: 'Roof', [rush]: '1' }).has(target), true);
  // loops, unknown fields, self, a bad dropdown value
  const kindRow = (await q('SELECT id FROM crm_custom_fields WHERE field_key=? AND project_id=?', [kind, t.projectId]))[0];
  await assert.rejects(() => fw.saveFieldRules(t.scope, { field_id: kindRow.id, rules: [{ field: target, value: 'x' }] }), /depend on each other/);
  await assert.rejects(() => fw.saveFieldRules(t.scope, { field_id: kindRow.id, rules: [{ field: kind, value: 'Roof' }] }), /itself/);
  await assert.rejects(() => fw.saveFieldRules(t.scope, { field_id: row[0].id, rules: [{ field: 'nope', value: 'x' }] }), /not found/);
  await assert.rejects(() => fw.saveFieldRules(t.scope, { field_id: row[0].id, rules: [{ field: kind, value: 'Shed' }] }), /choices/);
  // clearing
  await fw.saveFieldRules(t.scope, { field_id: row[0].id, rules: [] });
  assert.equal((await q('SELECT show_if_field FROM crm_custom_fields WHERE id=?', [row[0].id]))[0].show_if_field, null);
  // page action posts rule_field_N pairs
  const r = await post(t, CF(t, '&tab=contact'), { action: 'save-field-rules', field_id: row[0].id, mode: 'or', rule_field_0: rush, rule_value_0: '1', rule_field_1: kind, rule_value_1: 'Gutter' });
  assert.equal(r.status, 200); assert.equal(r.json.result.rules.length, 2);
  const read = JSON.parse((await t.b.get(CF(t, '&tab=contact'))).body);
  assert.equal(read.extra.folders.length, 1); assert.equal(read.extra.folders[0].fields, 1);
});

test('F-064 / folders: tick fields to archive, restore or move; one foreign id stops the whole call; only an owner or admin; other project and workspace see nothing', async () => {
  const t = await workspace();
  const ids = [];
  for (const l of ['A', 'B', 'C']) { const f = await depth.createField(t.scope, { object_type: 'contact', label: `Fld ${l}`, field_type: 'text' }); ids.push(f.id); }
  const comp = await depth.createField(t.scope, { object_type: 'company', label: 'Co field', field_type: 'text' });
  const fo = await fw.saveFolder(t.scope, { object_type: 'contact', name: 'Group' });
  const mv = await fw.bulkFields(t.scope, { op: 'move', ids, folder_id: fo.id });
  assert.equal(mv.changed, 3);
  assert.equal((await fw.listFolders(t.scope, 'contact'))[0].fields, 3);
  await assert.rejects(() => fw.bulkFields(t.scope, { op: 'move', ids: [comp.id], folder_id: fo.id }), /own record type/);
  await fw.bulkFields(t.scope, { op: 'archive', ids: [ids[0], ids[1]] });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_custom_fields WHERE project_id=? AND archived_at IS NOT NULL', [t.projectId]))[0].n, 2);
  await fw.bulkFields(t.scope, { op: 'restore', ids: [ids[0]] });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_custom_fields WHERE project_id=? AND archived_at IS NOT NULL', [t.projectId]))[0].n, 1);
  await fw.bulkFields(t.scope, { op: 'move', ids, folder_id: '' });
  assert.equal((await fw.listFolders(t.scope, 'contact'))[0].fields, 0);
  // isolation
  const o = await workspace('Other'); const p2 = await second(t);
  const foreign = (await depth.createField(o.scope, { object_type: 'contact', label: 'Theirs', field_type: 'text' })).id;
  await assert.rejects(() => fw.bulkFields(t.scope, { op: 'archive', ids: [ids[2], foreign] }), /nothing was changed/);
  assert.equal((await q('SELECT archived_at FROM crm_custom_fields WHERE id=?', [ids[2]]))[0].archived_at, null, 'nothing changed');
  assert.equal((await q('SELECT archived_at FROM crm_custom_fields WHERE id=?', [foreign]))[0].archived_at, null);
  await assert.rejects(() => fw.bulkFields({ ...t.scope, projectId: p2 }, { op: 'archive', ids: [ids[2]] }), /nothing was changed/);
  await assert.rejects(() => fw.saveFolder({ ...t.scope, projectId: p2 }, { folder_id: fo.id, name: 'Hijack' }), /not found/);
  await assert.rejects(() => fw.deleteFolder(o.scope, { folder_id: fo.id }), /not found/);
  assert.equal((await fw.listFolders({ ...t.scope, projectId: p2 }, 'contact')).length, 0);
  // permission, on the function: a member is refused even with the owner role claimed in the scope
  const m = await member(t);
  for (const fn of [() => fw.bulkFields({ ...m.scope, role: 'owner' }, { op: 'archive', ids: [ids[2]] }), () => fw.saveFolder({ ...m.scope, role: 'owner' }, { object_type: 'contact', name: 'X' }),
    () => fw.saveFieldRules({ ...m.scope, role: 'owner' }, { field_id: ids[2], rules: [] }), () => fw.deleteFolder({ ...m.scope, role: 'owner' }, { folder_id: fo.id })]) await assert.rejects(fn, /owner or admin/);
  assert.equal((await post(m, CF(t), { action: 'bulk-fields', op: 'archive', ids: String(ids[2]) })).status, 403);
  // the page action and the delete
  assert.equal((await post(t, CF(t), { action: 'bulk-fields', op: 'archive', ids: `${ids[0]},${ids[1]}` })).json.result.changed, 2);
  assert.equal((await post(t, CF(t), { action: 'delete-folder', folder_id: fo.id })).json.result.deleted, true);
});

// ================= side panel, linked conversations and appointments =================
async function appointmentFor(t, contactId, startMs) {
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,'America/New_York','[]',?)", [t.workspaceId, t.projectId, `tok${++seq}`.padEnd(32, 'x'), `Cal ${seq}`, 'secret'.padEnd(64, 's')]);
  const a = await q("INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    [t.workspaceId, t.projectId, cal.insertId, contactId, 'Roof walk', startMs, startMs + 1800000, startMs, startMs + 1800000, `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`, 'h'.repeat(64), 'm'.repeat(64)]);
  return { id: Number(a.insertId), calendarId: Number(cal.insertId) };
}
test('D-A1-026 / 027 / 028: a company panel shows its contacts\' conversations, appointments and tasks and its own notes; messages and bookings link to it; previous and next follow the list', async () => {
  const t = await workspace();
  const co = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  const co2 = await depth.createCompany(t.scope, { name: 'Beta Builders', domain: 'beta.example' });
  const c = await crm.createContactTx(t.scope, { name: 'Pat Acme', email: 'pat@acme.example' });
  await depth.setContactCompany(t.scope, { contact_id: c.id, company_id: co.id });
  const stranger = await crm.createContactTx(t.scope, { name: 'Stan Stranger', email: 'stan@elsewhere.example' });
  await crm.createTask(null, t.scope, { contact_id: c.id, title: 'Call Pat' }).catch(async () => q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, c.id, 'Call Pat']));
  const when = Date.now() + 86400000;
  const appt = await appointmentFor(t, c.id, when);
  const strangerAppt = await appointmentFor(t, stranger.id, when + 3600000);
  // a conversation started from the company page, and a stranger's one linked by hand
  const start = await pn.startConversation(t.scope, { kind: 'company', id: co.id, contact_id: c.id, channel: 'email' });
  assert.equal(start.linked, true);
  await assert.rejects(() => pn.startConversation(t.scope, { kind: 'company', id: co.id, contact_id: stranger.id, channel: 'email' }), /company's contacts/);
  const sconv = await (await import('../src/crm/messaging.js')).openConversation(t.scope, { contact_id: stranger.id, channel: 'email' });
  let panel = await pn.readPanel(t.scope, { kind: 'company', id: co.id });
  assert.equal(panel.counts.conversations, 1); assert.equal(panel.counts.appointments, 1); assert.equal(panel.counts.tasks, 1); assert.equal(panel.contacts.length, 1);
  assert.equal(panel.appointments[0].id, appt.id);
  await pn.linkConversations(t.scope, { kind: 'company', id: co.id, conversation_ids: [sconv.id] });
  await pn.linkAppointments(t.scope, { kind: 'company', id: co.id, appointment_ids: [strangerAppt.id] });
  panel = await pn.readPanel(t.scope, { kind: 'company', id: co.id });
  assert.equal(panel.counts.conversations, 2); assert.equal(panel.counts.appointments, 2);
  assert.equal(panel.conversations.find(x => x.id === Number(sconv.id)).linked, true);
  await pn.linkConversations(t.scope, { kind: 'company', id: co.id, conversation_ids: [sconv.id], unlink: '1' });
  assert.equal((await pn.readPanel(t.scope, { kind: 'company', id: co.id })).counts.conversations, 1);
  // notes
  const n = await pn.addPanelNote(t.scope, { kind: 'company', id: co.id, body: 'Prefers morning calls' });
  assert.equal((await pn.readPanel(t.scope, { kind: 'company', id: co.id })).notes[0].body, 'Prefers morning calls');
  const m = await member(t);
  await assert.rejects(() => pn.deletePanelNote({ ...m.scope, role: 'owner' }, { note_id: n.id }), /author or an admin/);
  await pn.deletePanelNote(t.scope, { note_id: n.id });
  assert.equal((await pn.readPanel(t.scope, { kind: 'company', id: co.id })).notes.length, 0);
  // isolation: another project, another workspace, foreign ids
  const o = await workspace('Other'); const p2 = await second(t);
  await assert.rejects(() => pn.readPanel({ ...t.scope, projectId: p2 }, { kind: 'company', id: co.id }), /not found/);
  await assert.rejects(() => pn.readPanel(o.scope, { kind: 'company', id: co.id }), /not found/);
  await assert.rejects(() => pn.addPanelNote(o.scope, { kind: 'company', id: co.id, body: 'x' }), /not found/);
  const ocon = await crm.createContactTx(o.scope, { name: 'Oscar', email: 'o@example.com' }); const oconv = await (await import('../src/crm/messaging.js')).openConversation(o.scope, { contact_id: ocon.id, channel: 'email' });
  await assert.rejects(() => pn.linkConversations(t.scope, { kind: 'company', id: co.id, conversation_ids: [sconv.id, oconv.id] }), /nothing was changed/);
  assert.equal((await q('SELECT company_id FROM crm_conversations WHERE id=?', [oconv.id]))[0].company_id, null);
  await assert.rejects(() => pn.linkAppointments({ ...t.scope, projectId: p2 }, { kind: 'company', id: co.id, appointment_ids: [appt.id] }), /not found/);
  // page: the panel renders, with previous and next, tabs and the hide-empty switch; the JSON read carries it
  const page = await t.b.get(`/crm/companies?project=${t.projectId}&company=${co.id}`);
  assert.match(page.body, /data-record-panel/); assert.match(page.body, /data-panel-next|data-panel-prev/); assert.match(page.body, /data-hide-empty/);
  const tabs = await t.b.get(`/crm/companies?project=${t.projectId}&company=${co.id}&ptab=conversations`);
  assert.match(tabs.body, /Open thread/);
  const read = JSON.parse((await t.b.get(CO(t, `&company=${co.id}`))).body);
  assert.equal(read.extra.panel.counts.contacts, 1); assert.ok(read.extra.panel.next || read.extra.panel.prev);
  assert.ok(co2);
  // page actions
  assert.equal((await post(t, CO(t), { action: 'add-panel-note', company_id: co.id, body: 'Via the page' })).status, 200);
  assert.equal((await post(o, CO(o), { action: 'add-panel-note', company_id: co.id, body: 'Not yours' })).status, 404);
});

test('D-A1-026 / 028: a custom record has the same panel; a booking made from a company links it', async () => {
  const t = await workspace();
  const obj = await import('../src/crm/custom-objects.js');
  const type = await obj.createType(t.scope, { singular: 'Property', plural: 'Properties' });
  const rec = await obj.createRecord(t.scope, { type_id: type.id, name: '12 Main St' });
  const c = await crm.createContactTx(t.scope, { name: 'Rita Record', email: 'rita@example.com' });
  await obj.addLink(t.scope, { record_id: rec.id, target_kind: 'contact', target_id: c.id });
  const panel = await pn.readPanel(t.scope, { kind: 'record', id: rec.id });
  assert.equal(panel.contacts.length, 1);
  const conv = await pn.startConversation(t.scope, { kind: 'record', id: rec.id, contact_id: c.id, channel: 'sms' });
  assert.ok(conv.id);
  assert.equal((await q('SELECT record_id FROM crm_conversations WHERE id=?', [conv.id]))[0].record_id, rec.id);
  const a = await appointmentFor(t, c.id, Date.now() + 86400000);
  await pn.linkAppointments(t.scope, { kind: 'record', id: rec.id, appointment_ids: [a.id] });
  assert.equal((await q('SELECT record_id FROM crm_appointments WHERE id=?', [a.id]))[0].record_id, rec.id);
  const page = await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}&record=${rec.id}`);
  assert.match(page.body, /data-record-panel/); assert.match(page.body, /data-kind="record"/);
  const o = await workspace('Other');
  await assert.rejects(() => pn.readPanel(o.scope, { kind: 'record', id: rec.id }), /not found/);
  const unlinked = await crm.createContactTx(t.scope, { name: 'Not linked' });
  await assert.rejects(() => pn.bookFor(t.scope, { kind: 'record', id: rec.id, contact_id: unlinked.id, calendar_id: a.calendarId, date: '2030-01-07', time: '10:00' }), /record's contacts/);
});

// ================= object names =================
test('D-A1-036: Contacts, Companies and Opportunities can be renamed for the workspace; owner or admin only; the pages and tool answers use the new words', async () => {
  const t = await workspace();
  assert.equal((await pn.getLabels(t.scope)).contacts.plural, 'Contacts');
  const m = await member(t);
  await assert.rejects(() => pn.saveLabels({ ...m.scope, role: 'owner' }, { contacts_singular: 'Client', contacts_plural: 'Clients' }), /owner or admin/);
  assert.equal((await post(m, CF(t), { action: 'save-labels', contacts_plural: 'Clients' })).status, 403);
  const r = await post(t, CF(t), { action: 'save-labels', contacts_singular: 'Client', contacts_plural: 'Clients', companies_plural: 'Accounts', companies_singular: 'Account', opportunities_singular: 'Job', opportunities_plural: 'Jobs' });
  assert.equal(r.status, 200); assert.equal(r.json.result.contacts.plural, 'Clients');
  const contacts = JSON.parse((await t.b.get(CT(t))).body);
  assert.equal(contacts.head.title, 'Clients'); assert.ok(contacts.head.tabs.some(x => x.label === 'Accounts'));
  assert.ok(contacts.head.actions.some(a => /Add client/.test(a.label)));
  const opps = JSON.parse((await t.b.get(`/crm/opportunities?format=json&project=${t.projectId}`)).body);
  assert.ok(opps.head.tabs.some(x => x.label === 'Jobs')); assert.ok(opps.head.actions.some(a => /Add job/.test(a.label)));
  // another workspace and another project keep the standard words
  const o = await workspace('Other'); assert.equal((await pn.getLabels(o.scope)).contacts.plural, 'Contacts');
  assert.equal((await pn.getLabels({ ...t.scope, projectId: await second(t) })).contacts.plural, 'Contacts');
  // unsafe words and long words are refused; empty goes back to the standard
  await assert.rejects(() => pn.saveLabels(t.scope, { contacts_plural: '<b>x</b>' }), /letters, numbers/);
  await assert.rejects(() => pn.saveLabels(t.scope, { contacts_plural: 'x'.repeat(31) }), /30 characters/);
  const back = await pn.saveLabels(t.scope, {});
  assert.equal(back.contacts.plural, 'Contacts'); assert.equal(back.contacts.custom, false);
  assert.match((await t.b.get(`/crm/custom-fields?project=${t.projectId}&tab=labels`)).body, /data-labels/);
});

// ================= API and MCP =================
test('API / MCP: the W1.4 tools refuse a write without confirm, and run with it', async () => {
  const t = await workspace();
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'agent', scopes: ['read', 'write', 'run'] });
  const H = { authorization: `Bearer ${key.raw}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  const mcp = async (name, args) => { const r = (await app.inject({ method: 'POST', url: '/mcp', headers: H, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json().result; return { isError: r.isError === true, body: JSON.parse(r.content[0].text) }; };
  const refused = await mcp('crm_contact_import', { project: t.projectId, csv: 'name,email\nA,a@rankhub-fixtures.com\n' });
  assert.equal(refused.isError, true); assert.equal(refused.body.error, 'confirm_required');
  const pv = await mcp('crm_contact_import', { project: t.projectId, csv: 'First Name,Last Name,Email\nAnn,Api,ann@rankhub-fixtures.com\n', source: 'hubspot', confirm: true });
  assert.equal(pv.isError, false, JSON.stringify(pv.body).slice(0, 300)); assert.equal(pv.body.result.counts.create, 1);
  const ap = await mcp('crm_contact_import', { project: t.projectId, apply: true, batch_id: pv.body.result.id, confirm: true });
  assert.equal(ap.body.result.created, 1);
  const bad = await mcp('crm_deal_import', { project: t.projectId, csv: 'email,deal name\nghost@rankhub-fixtures.com,Job\n', confirm: true });
  assert.equal(bad.body.result.counts.rejected, 1); assert.equal(bad.body.result.errors[0].code, 'E_CONTACT_NOT_FOUND');
  const hist = await mcp('crm_import_history', { project: t.projectId, errors_batch: bad.body.result.id });
  assert.ok(hist.body.extra.imports.length >= 2); assert.match(hist.body.extra.errorReport.csv, /E_CONTACT_NOT_FOUND/);
  // a key cannot read another workspace's error list
  const o = await workspace('Other'); const okey = await createKey({ workspaceId: o.workspaceId, userId: o.userId, name: 'agent', scopes: ['read', 'write', 'run'] });
  const OH = { ...H, authorization: `Bearer ${okey.raw}` };
  const omcp = async (name, args) => { const r = (await app.inject({ method: 'POST', url: '/mcp', headers: OH, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json().result; return { isError: r.isError === true, body: JSON.parse(r.content[0].text) }; };
  const h2 = await omcp('crm_import_history', { project: o.projectId, errors_batch: bad.body.result.id });
  assert.equal(h2.body.extra.errorReport, null);
  // owner-only settings are never changed with a key (existing rule); the confirm gate comes first, then the owner check
  assert.equal((await mcp('crm_field_folder_save', { project: t.projectId, object_type: 'contact', name: 'G' })).body.error, 'confirm_required');
  const refusedKey = await mcp('crm_field_folder_save', { project: t.projectId, object_type: 'contact', name: 'G', confirm: true });
  assert.equal(refusedKey.isError, true); assert.match(JSON.stringify(refusedKey.body), /owner or admin/);
  assert.equal((await mcp('crm_labels_save', { project: t.projectId, contacts_plural: 'Clients', confirm: true })).isError, true);
  assert.equal((await mcp('crm_auto_company_save', { project: t.projectId, on: true, confirm: true })).isError, true);
  assert.equal((await mcp('crm_fields_bulk', { project: t.projectId, ids: [1], op: 'archive', confirm: true })).isError, true);
  assert.equal((await fw.listFolders(t.scope, 'contact')).length, 0, 'nothing was made');
  const f = await fw.saveFolder(t.scope, { object_type: 'contact', name: 'G' });
  const fld = await depth.createField(t.scope, { object_type: 'contact', label: 'Z', field_type: 'text' });
  await fw.bulkFields(t.scope, { ids: [fld.id], op: 'move', folder_id: f.id });
  const cf = await mcp('crm_custom_fields', { project: t.projectId, tab: 'contact' });
  assert.equal(cf.body.extra.folders[0].fields, 1); assert.equal(cf.body.extra.fields[0].folder_name, 'G');
  const co = await depth.createCompany(t.scope, { name: 'Panel Co' });
  const panel = await mcp('crm_company_panel', { project: t.projectId, company_id: co.id });
  assert.equal(panel.body.extra.panel.name, 'Panel Co');
  const note = await mcp('crm_panel_note_add', { project: t.projectId, company_id: co.id, body: 'via mcp', confirm: true });
  assert.equal(note.isError, false);
  await pn.saveLabels(t.scope, { contacts_plural: 'Clients' });
  assert.equal((await mcp('crm_labels', { project: t.projectId })).body.extra.labels.contacts.plural, 'Clients');
  await imp.saveAutoCompany(t.scope, { on: '1' });
  assert.equal((await mcp('crm_import_history', { project: t.projectId })).body.extra.autoCompany.on, true);
});
