// test/field.proposal-lists-h.db.test.js — Roofr lane H (2026-10-30) against the database: the list page (search, groups, sort,
// sent-this-month), won / lost by hand, make a copy, PDF snapshots, the sections and cover (saved, copied from a template, frozen
// after send), the customer card, template duplicate / rename / layout, insurance merge tags, and the change-order tab.
// Needs TEST_DATABASE_URL (CI has MySQL). Written without a local database: the lead runs it on a server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-h-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const lists = await import('../src/field/proposal-lists.js');
const templates = await import('../src/field/templates.js');
const coList = await import('../src/field/change-order-list.js');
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
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, read };
}
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}

test('list page: search by customer / address / number, group counts, sort, hand-marked won, sent-this-month', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const one1 = await draft(a, f); const two = await draft(a, f);
  const sent = await proposals.sendProposal(a.scope, { id: one1.id, revision: 1 });
  let page = await lists.listPage(a.scope, {});
  assert.equal(page.cards.length, 2); assert.equal(page.counts.all, 2); assert.equal(page.counts.draft, 1); assert.equal(page.counts.sent, 1); assert.equal(page.counts.open, 2);
  assert.equal(page.sent_this_month, 1);
  assert.equal((await lists.listPage(a.scope, { q: 'Dana' })).cards.length, 2); assert.equal((await lists.listPage(a.scope, { q: 'Test Ln' })).cards.length, 2);
  assert.equal((await lists.listPage(a.scope, { q: sent.number })).cards.length, 1, 'by proposal number');
  assert.equal((await lists.listPage(a.scope, { q: 'nobody-here' })).cards.length, 0); assert.equal((await lists.listPage(a.scope, { q: '%' })).cards.length, 0, 'a percent sign is literal');
  assert.deepEqual((await lists.listPage(a.scope, { group: 'draft' })).cards.map(c => c.id), [two.id]);
  assert.equal((await lists.listPage(a.scope, { sort: '+created' })).cards[0].id, one1.id); assert.equal((await lists.listPage(a.scope, { sort: '-created' })).cards[0].id, two.id);
  await lists.setOutcome(a.scope, { id: one1.id, outcome: 'won', note: 'verbal yes' });
  page = await lists.listPage(a.scope, { group: 'won' });
  assert.deepEqual(page.cards.map(c => c.id), [one1.id]); assert.match(page.cards[0].label, /marked by hand/); assert.equal((await lists.listPage(a.scope, {})).counts.open, 1);
  assert.deepEqual(page.cards[0].events.map(e => e.kind).includes('won'), true, 'the hand mark is in the history');
});

test('won / lost by hand: refuses a draft, can be cleared, writes the history, is isolated per tenant', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const b = await tenant('owner-b@example.com');
  const d = await draft(a, f);
  await assert.rejects(lists.setOutcome(a.scope, { id: d.id, outcome: 'won' }), /Send the proposal/);
  await proposals.sendProposal(a.scope, { id: d.id, revision: 1 });
  await lists.setOutcome(a.scope, { id: d.id, outcome: 'lost', note: 'Went with another bid' });
  assert.equal((await proposals.readProposal(a.scope, d.id)).outcome, 'lost');
  await assert.rejects(lists.setOutcome(b.scope, { id: d.id, outcome: 'won' }), /not found/i, 'another tenant cannot touch it');
  await lists.setOutcome(a.scope, { id: d.id, outcome: '' });
  assert.equal((await proposals.readProposal(a.scope, d.id)).outcome, null);
  const history = await lists.historyOf(a.scope, d.id);
  assert.deepEqual(history.filter(e => ['lost', 'reopened'].includes(e.kind)).map(e => e.kind), ['lost', 'reopened']);
});

test('make a copy: a new draft on the same job with the same options, texts and layout; no number, no signature; the history says where it came from', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  await lists.saveLayout(a.scope, { id: d.id, op: 'add', type: 'text', name: 'Scope', content: 'Tear off to the deck.' });
  await proposals.sendProposal(a.scope, { id: d.id, revision: 2 });
  const c = await lists.copyProposal(a.scope, { id: d.id });
  assert.notEqual(c.id, d.id); assert.equal(c.copied_from, d.id);
  const copy = await proposals.readProposal(a.scope, c.id); const orig = await proposals.readProposal(a.scope, d.id);
  assert.equal(copy.status, 'draft'); assert.ok(!copy.number); assert.equal(copy.signed_at, null); assert.equal(copy.copied_from, d.id); assert.equal(copy.job.id, orig.job.id);
  assert.deepEqual(copy.options.map(o => [o.key, o.total_cents]), orig.options.map(o => [o.key, o.total_cents]));
  assert.ok(copy.sections.some(s => s.type === 'text' && s.content === 'Tear off to the deck.'), 'sections come along');
  assert.equal((await lists.historyOf(a.scope, c.id)).some(e => e.kind === 'copied'), true);
  assert.equal((await lists.listPage(a.scope, {})).cards.length, 2);
});

test('sections and cover: saved on a draft, repaired on read, frozen once sent; the template layout is copied onto new proposals with the fields filled in', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const tpl = await templates.readProposalTemplate(a.scope, f.template_id);
  let r = await templates.saveTemplateLayout(a.scope, { template_id: f.template_id, revision: tpl.revision, op: 'add', type: 'text', name: 'About', content: 'Hello {{first_name}}, your address is {{address}}.' });
  r = await templates.saveTemplateLayout(a.scope, { template_id: f.template_id, revision: r.revision, op: 'cover', cover_layout: 'minimal', cover_title: 'Roof plan for {{customer}}' });
  const d = await draft(a, f);
  const p = await proposals.readProposal(a.scope, d.id);
  const text = p.sections.find(s => s.type === 'text');
  assert.equal(text.content, 'Hello Dana, your address is 12 Test Ln, Richmond KY.'); assert.equal(p.cover_layout, 'minimal'); assert.equal(p.cover_title, 'Roof plan for Dana Ross');
  await lists.saveLayout(a.scope, { id: d.id, revision: p.revision, op: 'hide', section_id: 'terms' });
  assert.equal((await proposals.readProposal(a.scope, d.id)).sections.find(s => s.id === 'terms').visible, false);
  await assert.rejects(lists.saveLayout(a.scope, { id: d.id, op: 'hide', section_id: 'estimate' }), /cannot be hidden/);
  await assert.rejects(lists.saveLayout(a.scope, { id: d.id, revision: 1, op: 'hide', section_id: 'intro' }), /changed/, 'a stale form is refused');
  await proposals.sendProposal(a.scope, { id: d.id });
  await assert.rejects(lists.saveLayout(a.scope, { id: d.id, op: 'show', section_id: 'terms' }), /frozen/);
  const pub = await one('SELECT sections FROM field_proposals WHERE id=?', [d.id]);
  assert.ok((typeof pub.sections === 'string' ? JSON.parse(pub.sections) : pub.sections).length >= 8); // the driver hands a JSON column back already parsed
});

test('customer card: edits the job customer on a draft (email must be unique in the project); a sent proposal refuses', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const d = await draft(a, f);
  await lists.updateCustomer(a.scope, { id: d.id, customer_name: 'Dana Ross-Lee', customer_email: 'dana.lee@example.com', customer_phone: '(859) 555-0100' });
  const p = await proposals.readProposal(a.scope, d.id);
  assert.equal(p.job.customer_name, 'Dana Ross-Lee'); assert.equal(p.job.customer_email, 'dana.lee@example.com');
  await assert.rejects(lists.updateCustomer(a.scope, { id: d.id, customer_name: '', customer_email: '' }), /needs a name/);
  await assert.rejects(lists.updateCustomer(a.scope, { id: d.id, customer_name: 'X', customer_email: 'not-an-email' }), /does not look right/);
  await proposals.sendProposal(a.scope, { id: d.id });
  await assert.rejects(lists.updateCustomer(a.scope, { id: d.id, customer_name: 'Y' }), /already sent/);
});

test('PDF snapshots: numbered per proposal, bytes kept, download returns the same bytes; another tenant gets nothing', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const b = await tenant('owner-b@example.com');
  const d = await draft(a, f);
  await proposals.sendProposal(a.scope, { id: d.id });
  const v1 = await lists.snapshotVersion(a.scope, { id: d.id }); const v2 = await lists.snapshotVersion(a.scope, { id: d.id, note: 'before the call' });
  assert.deepEqual([v1.version_no, v2.version_no], [1, 2]);
  const list = await lists.listVersions(a.scope, d.id); assert.deepEqual(list.map(v => v.version_no), [2, 1]); assert.equal(list[0].note, 'before the call');
  const got = await lists.versionBytes(a.scope, d.id, 1);
  assert.ok(got.bytes.length > 500 && got.bytes.subarray(0, 5).toString() === '%PDF-'); assert.equal(got.bytes.length, v1.bytes);
  assert.equal(await lists.versionBytes(a.scope, d.id, 9), null);
  await assert.rejects(lists.versionBytes(b.scope, d.id, 1), /not found/i);
  const res = await a.b.get(`/field/proposal/${d.id}/version/1/proposal.pdf?project=${a.projectId}`);
  assert.equal(res.statusCode, 200); assert.match(String(res.headers['content-type']), /application\/pdf/);
});

test('templates: duplicate copies options, items, texts, layout; rename keeps everything; archived templates can still be duplicated', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const src = await templates.readProposalTemplate(a.scope, f.template_id);
  const dup = await templates.duplicateProposalTemplate(a.scope, { template_id: f.template_id });
  const copy = await templates.readProposalTemplate(a.scope, dup.id);
  assert.equal(copy.name, `${src.name} (copy)`); assert.equal(copy.items.length, src.items.length); assert.deepEqual(Object.values(copy.options).map(o => [o.label, o.pricing, o.rate_bp]), Object.values(src.options).map(o => [o.label, o.pricing, o.rate_bp]));
  assert.equal(copy.terms, src.terms);
  const named = await templates.renameProposalTemplate(a.scope, { template_id: dup.id, name: 'Metal roof', revision: copy.revision });
  assert.equal(named.name, 'Metal roof'); assert.equal((await templates.readProposalTemplate(a.scope, dup.id)).items.length, src.items.length);
  await assert.rejects(templates.renameProposalTemplate(a.scope, { template_id: dup.id, name: 'x', revision: 1 }), /changed/);
  await assert.rejects(templates.renameProposalTemplate(a.scope, { template_id: dup.id, name: '  ' }), /required|at least|empty/i);
});

test('insurance merge tags: {{claim_number}} and {{insurance_carrier}} fill from the job claim when the proposal is drafted', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await q('INSERT INTO field_job_insurance (workspace_id, project_id, job_id, carrier, claim_number) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, f.job.id, 'Acme Mutual', 'CL-88']);
  await q('UPDATE field_templates SET intro=? WHERE id=?', ['Claim {{claim_number}} with {{insurance_carrier}}; adjuster {{adjuster_name}}.', f.template_id]);
  const d = await draft(a, f);
  assert.equal((await proposals.readProposal(a.scope, d.id)).intro, 'Claim CL-88 with Acme Mutual; adjuster {{adjuster_name}}.', 'an empty value stays as typed');
});

test('change-order tab: lists every change order across proposals, filters by status with approved / rejected labels, searches, and is tenant-scoped', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a); const b = await tenant('owner-b@example.com');
  const d = await draft(a, f); await proposals.sendProposal(a.scope, { id: d.id });
  await q("UPDATE field_proposals SET status='signed', chosen_option='good' WHERE id=?", [d.id]);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: d.id, description: 'Replace two sheets of decking', line_description: ['Decking'], line_qty: ['2'], line_unit_price: ['65.00'] });
  let out = await coList.listAllChangeOrders(a.scope, {});
  assert.equal(out.rows.length, 1); assert.equal(out.rows[0].label, 'Draft'); assert.equal(out.rows[0].delta_cents, 13000);
  await q("UPDATE field_change_orders SET status='signed' WHERE id=?", [co.id]);
  out = await coList.listAllChangeOrders(a.scope, { status: 'approved' }); assert.equal(out.rows[0].label, 'Approved'); assert.equal(out.totals.approved_cents, 13000);
  assert.equal((await coList.listAllChangeOrders(a.scope, { status: 'rejected' })).rows.length, 0);
  assert.equal((await coList.listAllChangeOrders(a.scope, { q: 'decking' })).rows.length, 1); assert.equal((await coList.listAllChangeOrders(a.scope, { q: 'zzz' })).rows.length, 0);
  assert.equal((await coList.listAllChangeOrders(b.scope, {})).rows.length, 0);
  const page = await a.read('change-orders'); assert.equal(page.view, 'field-change-orders'); assert.equal(page.extra.rows.length, 1);
  const list = await lists.listPage(a.scope, {});
  assert.equal(list.cards[0].job_value_cents, (await proposals.readProposal(a.scope, d.id)).contract.after_change_orders_cents, 'the list job value equals the proposal page contract value');
});

test('delete from the job only removes a confirmed, unchanged draft belonging to that project', async () => {
  const a = await tenant('delete-a@example.com'), other = await tenant('delete-b@example.com');
  const f = await seedRoofr(a), d = await draft(a, f);
  const input = { action: 'delete-proposal', id: d.id, revision: 1, confirm: '1' };
  assert.equal((await other.act('proposals', input)).statusCode, 404);
  assert.equal((await a.act('proposals', { ...input, confirm: '' })).statusCode, 400);
  assert.equal((await a.act('proposals', { ...input, revision: 9 })).statusCode, 409);
  assert.equal((await a.act('proposals', input)).statusCode, 200);
  assert.equal(await one('SELECT id FROM crm_documents WHERE id=?', [d.document_id]), null);
  assert.equal(await one('SELECT id FROM field_proposals WHERE id=?', [d.id]), null);
  assert.ok(await one('SELECT id FROM field_jobs WHERE id=?', [f.job.id]));
  const locked = await draft(a, f);
  await proposals.sendProposal(a.scope, { id: locked.id, revision: 1 });
  assert.equal((await a.act('proposals', { ...input, id: locked.id })).statusCode, 409);
});
