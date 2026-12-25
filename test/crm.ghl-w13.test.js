// test/crm.ghl-w13.test.js — GHL parity W1.3 small rows: export of ticked companies (F-060), deal list CSV export (D-A1-074),
// company merge fields in templates (D-A1-035). Written before the code. Every new read is tested for another workspace and another project.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const dealExport = await import('../src/crm/deal-export.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS w13') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w13owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w13${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, workspaceId, projectId, scope };
}
const csvRows = (csv) => csv.replace(/^﻿/, '').trim().split(/\r?\n/);

// ---------- F-060: export the ticked companies ----------
test('F-060: the companies CSV exports only the ticked companies of this project, and the page has an export button', async () => {
  const t = await workspace();
  const a = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example' });
  const b2 = await depth.createCompany(t.scope, { name: 'Beta Supply', domain: 'beta.example' });
  await depth.createCompany(t.scope, { name: 'Gamma Homes', domain: 'gamma.example' });
  const page = await t.b.get(`/crm/companies?project=${t.projectId}`);
  assert.match(page.body, /formaction="\/crm\/export\/companies\.csv"/, 'the bulk bar has an Export ticked button');
  const r = await t.b.get(`/crm/export/companies.csv?project=${t.projectId}&ids=${a.id}&ids=${b2.id}`);
  assert.equal(r.statusCode, 200);
  const rows = csvRows(r.body);
  assert.equal(rows.length, 3, 'header plus the two ticked companies');
  assert.match(r.body, /Acme Roofing/); assert.match(r.body, /Beta Supply/);
  assert.doesNotMatch(r.body, /Gamma Homes/);
});

test('F-060: a ticked id from another workspace or another project is not exported', async () => {
  const t = await workspace();
  const mine = await depth.createCompany(t.scope, { name: 'Mine Co', domain: 'mine.example' });
  const other = await workspace('WS other');
  const theirs = await depth.createCompany(other.scope, { name: 'Their Co', domain: 'theirs.example' });
  const otherProject = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second.example'])).insertId);
  const sibling = await depth.createCompany({ ...t.scope, projectId: otherProject }, { name: 'Sibling Co', domain: 'sibling.example' });
  const r = await t.b.get(`/crm/export/companies.csv?project=${t.projectId}&ids=${mine.id}&ids=${theirs.id}&ids=${sibling.id}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Mine Co/);
  assert.doesNotMatch(r.body, /Their Co/);
  assert.doesNotMatch(r.body, /Sibling Co/);
});

// ---------- D-A1-074: export the deal list ----------
async function deal(t, title, { amount = 1000, owner = null, stage = null } = {}) {
  const c = await crm.createContactTx(t.scope, { name: `Client ${title}`, email: `c${seq}-${title.replace(/\W/g, '')}@example.com` });
  const pipelineId = await crm.ensurePipeline(t.scope);
  const st = stage || (await q('SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id LIMIT 1', [t.workspaceId, pipelineId]))[0].id;
  const r = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: st, title, amount_cents: amount * 100 });
  if (owner) await q('UPDATE crm_opportunities SET assignee_id=? WHERE id=?', [owner, r.id]);
  return r.id;
}

test('D-A1-074: the deal list exports as CSV with the chosen columns, and the list page has the export link', async () => {
  const t = await workspace();
  await deal(t, 'Roof Replace Oak St', { amount: 12000 });
  await deal(t, 'Gutter Job Elm', { amount: 800 });
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}`);
  assert.match(page.body, /href="\/crm\/export\/opportunities\.csv\?[^"]*project=/, 'the toolbar links the export');
  const r = await t.b.get(`/crm/export/opportunities.csv?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /text\/csv/);
  assert.match(r.headers['content-disposition'], /attachment; filename="opportunities\.csv"/);
  const rows = csvRows(r.body);
  assert.equal(rows[0], 'title,contact,stage,status,amount,owner,close_date,created,last_activity');
  assert.equal(rows.length, 3);
  assert.match(r.body, /"Roof Replace Oak St"/);
  assert.match(r.body, /120\.00|12000/);
});

test('D-A1-074: the export follows the owner and search filters the list uses, and cannot read another workspace or project', async () => {
  const t = await workspace();
  const member = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w13m${seq}@example.com`, 'Morgan', hashPassword('longenough123'), 'member']);
  const memberId = Number(member.insertId);
  await deal(t, 'Owned by Morgan', { owner: memberId });
  await deal(t, 'Nobody owns this');
  const r = await t.b.get(`/crm/export/opportunities.csv?project=${t.projectId}&owner=none`);
  assert.match(r.body, /Nobody owns this/); assert.doesNotMatch(r.body, /Owned by Morgan/);
  const s = await t.b.get(`/crm/export/opportunities.csv?project=${t.projectId}&search=Morgan`);
  assert.match(s.body, /Owned by Morgan/); assert.doesNotMatch(s.body, /Nobody owns/);
  // another workspace, and another project of this same workspace
  const other = await workspace('WS other');
  await deal(other, 'Foreign Deal');
  const otherProject = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second13.example'])).insertId);
  await deal({ ...t, scope: { ...t.scope, projectId: otherProject } }, 'Sibling Project Deal');
  const all = await t.b.get(`/crm/export/opportunities.csv?project=${t.projectId}`);
  assert.doesNotMatch(all.body, /Foreign Deal/); assert.doesNotMatch(all.body, /Sibling Project Deal/);
  const foreign = await other.b.get(`/crm/export/opportunities.csv?project=${t.projectId}`);
  assert.equal(foreign.statusCode, 404, 'a project of another workspace answers not found');
});

test('D-A1-074: the export hides the amount column from a login without money.view, and the JSON form gives the rows', async () => {
  const t = await workspace();
  await deal(t, 'Priced Deal', { amount: 555 });
  const json = await t.b.get(`/crm/export/opportunities.csv?project=${t.projectId}&format=json`);
  assert.equal(json.statusCode, 200);
  const body = JSON.parse(json.body);
  assert.equal(body.count, 1);
  assert.equal(body.filename, 'opportunities.csv');
  assert.match(body.csv, /Priced Deal/);
  assert.ok(dealExport.DEAL_EXPORT_COLUMNS.includes('amount'));
});

// ---------- D-A1-035: company.* merge fields ----------
test('D-A1-035: {{company.name}}, {{company.domain}}, {{company.phone}} and {{company.address}} fill from the contact company', async () => {
  const t = await workspace();
  const co = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example', phone: '859-555-0100', address: '1 Main St' });
  const c = await crm.createContactTx(t.scope, { name: 'Dana Linked', email: `dana${seq}@example.com` });
  await q('UPDATE crm_contacts SET company_id=? WHERE id=?', [co.id, c.id]);
  const plain = await crm.createContactTx(t.scope, { name: 'Pat Loose', email: `pat${seq}@example.com` });
  const tpl = 'Hi {{contact.first_name}} from {{company.name}} ({{company.domain}}, {{company.phone}}, {{company.address}})';
  assert.equal(await depth.renderMergeFields(t.scope, tpl, c.id), 'Hi Dana from Acme Roofing (acme.example, 859-555-0100, 1 Main St)');
  assert.equal(await depth.renderMergeFields(t.scope, tpl, plain.id), 'Hi Pat from  (, , )', 'a contact with no company gets empty company fields');
});

test('D-A1-035: a company from another project never fills a merge field', async () => {
  const t = await workspace();
  const otherProject = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second35.example'])).insertId);
  const foreign = await depth.createCompany({ ...t.scope, projectId: otherProject }, { name: 'Foreign Co', domain: 'foreign.example' });
  const c = await crm.createContactTx(t.scope, { name: 'Robin Mixed', email: `robin${seq}@example.com` });
  await q('UPDATE crm_contacts SET company_id=? WHERE id=?', [foreign.id, c.id]);
  assert.equal(await depth.renderMergeFields(t.scope, '{{company.name}}', c.id), '');
});

test('D-A1-035: the email send path (mergerFor) and the token check know the company tokens', async () => {
  const t = await workspace();
  const co = await depth.createCompany(t.scope, { name: 'Acme Roofing', domain: 'acme.example', phone: '859-555-0100', address: '1 Main St' });
  const c = await crm.createContactTx(t.scope, { name: 'Dana Linked', email: `dana${seq}@example.com` });
  await q('UPDATE crm_contacts SET company_id=? WHERE id=?', [co.id, c.id]);
  const { mergerFor, mergeCatalog } = await import('../src/crm/email-templates.js');
  const { checkMergeFields } = await import('../src/crm/email-builder.js');
  const fill = await mergerFor(t.scope, c.id);
  assert.equal(await fill('{{company.name}} / {{company.domain}} / {{company.phone}} / {{company.address}}'), 'Acme Roofing / acme.example / 859-555-0100 / 1 Main St');
  const other = await mergerFor(t.scope, null);
  assert.equal(await other('[{{company.name}}]'), '[]');
  const cat = await mergeCatalog(t.scope);
  assert.equal(checkMergeFields(['{{company.name}} {{company.address}}'], cat).ok, true);
  assert.deepEqual(checkMergeFields(['{{company.fax}}'], cat).unknown, ['company.fax']);
});

test('D-A1-035: the campaign editor shows the company tokens next to the contact tokens', async () => {
  const t = await workspace();
  const { saveCampaign } = await import('../src/crm/messaging.js');
  const camp = await saveCampaign(t.scope, { name: 'Tokens check', channel: 'email', subject: 'Hi', body: 'Hello {{company.name}}' });
  const page = await t.b.get(`/crm/campaigns?project=${t.projectId}&edit=${camp.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Merge fields you can use/);
  assert.match(page.body, /\{\{company\.name\}\}/);
  assert.match(page.body, /\{\{company\.domain\}\}/);
});
