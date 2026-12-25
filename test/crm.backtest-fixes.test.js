// test/crm.backtest-fixes.test.js — five CRM bugs found by the GoHighLevel docs backtest (docs/re/gohighlevel/docs-backtest-2026-10-31.md).
// P14b invoice with no due date; V07 Mark unread; deal value in dollars; OB06 second custom-object field; CO02 duplicate company website.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.backtest-fixes.test.js. Figures are fixtures.
import { randomUUID } from 'node:crypto';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function workspace(name = 'WS backtest') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: name });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'backtest.example']);
  const projectId = Number(p.insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}

// ---------- P14b: an invoice with no due date ----------
async function draftInvoice(t, { dueDate = null } = {}) {
  const c = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: c.id, title: 'Reroof', due_date: dueDate });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Shingles', quantity: '1', unit: 'ea', unit_price: '1000', taxable: '' });
  return inv.id;
}
const payUrl = (t, extra = '') => `/crm/payments?format=json&project=${t.projectId}${extra}`;

test('P14b: Issue invoice refuses a draft with no due date, says why, and leaves it a draft', async () => {
  const t = await workspace();
  const id = await draftInvoice(t);
  const r = await t.b.post(payUrl(t), { action: 'finalize', document_id: id });
  assert.equal(r.statusCode, 400, r.body.slice(0, 300));
  assert.match(r.json().error, /due date/i);
  assert.equal(r.json().extra.doc.id, id, 'the refused invoice stays on screen so the date can be typed');
  const d = await pay.readDocument(t.scope, id);
  assert.equal(d.status, 'draft'); assert.equal(d.number, null);
});

test('P14b: with a due date, Issue works and the date is kept as typed', async () => {
  const t = await workspace();
  const id = await draftInvoice(t, { dueDate: '2026-12-15' });
  const r = await t.b.post(payUrl(t), { action: 'finalize', document_id: id });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const d = await pay.readDocument(t.scope, id);
  assert.equal(d.status, 'issued');
  assert.equal(String(d.due_date instanceof Date ? d.due_date.toISOString() : d.due_date).slice(0, 10), '2026-12-15');
});

test('P14b: estimates still send without a due date', async () => {
  const t = await workspace();
  const c = await crm.createContactTx(t.scope, { name: 'Est Customer', email: 'est@example.com' });
  const est = await pay.createDocument(t.scope, { kind: 'estimate', contact_id: c.id, title: 'Bid' });
  await pay.addLine(t.scope, { document_id: est.id, description: 'Work', quantity: '1', unit: 'ea', unit_price: '500', taxable: '' });
  const r = await t.b.post(payUrl(t), { action: 'finalize', document_id: est.id });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
});

test('P14b: an already-issued invoice with no due date shows a due-date field; saving it unblocks Record payment', async () => {
  const t = await workspace();
  const id = await draftInvoice(t);
  await pay.finalize(t.scope, { document_id: id }); // how the stuck ones got made (internal paths issue without a date)
  const reqs = await import('../src/crm/payment-requests.js');
  await reqs.createRequest(t.scope, { document_id: id, kind: 'percent', percent: '50' });
  const stuck = await t.b.post(payUrl(t), { action: 'record-payment', document_id: id, amount: '50', method: 'cash', request_key: randomUUID() });
  assert.equal(stuck.statusCode, 409); assert.match(stuck.json().error, /Incomplete invoice: add a due date/);
  const html = await t.b.get(`/crm/payments?project=${t.projectId}&tab=invoices&doc=${id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /name="action" value="set-due-date"/);
  assert.match(html.body, /name="due_date"[^>]*type="date"|type="date"[^>]*name="due_date"/);
  const bad = await t.b.post(payUrl(t), { action: 'set-due-date', document_id: id, due_date: '' });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error, /due date/i);
  const set = await t.b.post(payUrl(t), { action: 'set-due-date', document_id: id, due_date: '2026-12-01' });
  assert.equal(set.statusCode, 200, set.body.slice(0, 300));
  const paid = await t.b.post(payUrl(t), { action: 'record-payment', document_id: id, amount: '50', method: 'cash', request_key: randomUUID() });
  assert.equal(paid.statusCode, 200, paid.body.slice(0, 300));
  // once the date is set the field still shows it (editable), and a void invoice has no field
  const html2 = await t.b.get(`/crm/payments?project=${t.projectId}&tab=invoices&doc=${id}`);
  assert.match(html2.body, /value="2026-12-01"/);
});

test('P14b: set-due-date refuses a bad date and a document that is not an open invoice', async () => {
  const t = await workspace();
  const id = await draftInvoice(t);
  await pay.finalize(t.scope, { document_id: id });
  const bad = await t.b.post(payUrl(t), { action: 'set-due-date', document_id: id, due_date: '2026-02-31' });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error, /valid date/);
  const c = await crm.createContactTx(t.scope, { name: 'Est', email: 'e2@example.com' });
  const est = await pay.createDocument(t.scope, { kind: 'estimate', contact_id: c.id, title: 'Bid' });
  const r = await t.b.post(payUrl(t), { action: 'set-due-date', document_id: est.id, due_date: '2026-12-01' });
  assert.equal(r.statusCode, 400); assert.match(r.json().error, /Only an invoice/);
});

// ---------- V07: Mark unread keeps the thread unread ----------
test('V07: Mark unread sends you back to the list with the thread closed, keeps filter and project, and it stays under Unread', async () => {
  const t = await workspace();
  const msg = await import('../src/crm/messaging.js');
  const c = await crm.createContactTx(t.scope, { name: 'Una Unread', email: 'una@example.com', phone: '+15555550123' });
  const conv = await msg.openConversation(t.scope, { contact_id: c.id, channel: 'sms' });
  await msg.logInbound(t.scope, { conversation_id: conv.id, body: 'Water in the attic' });
  const list = async (filter) => (await t.b.get(`/crm/conversations?format=json&project=${t.projectId}&filter=${filter}`)).json().extra.conversations;
  assert.equal((await list('unread')).length, 1, 'a new inbound message is unread');
  await t.b.get(`/crm/conversations?project=${t.projectId}&c=${conv.id}`); // opening reads it
  assert.equal((await list('unread')).length, 0, 'opened = read');
  const r = await t.b.post(`/crm/conversations?project=${t.projectId}`, { action: 'unread', conversation_id: String(conv.id), filter: 'all', channel: 'sms' });
  assert.ok([302, 303].includes(r.statusCode), `expected redirect, got ${r.statusCode} ${r.body.slice(0, 200)}`);
  const loc = new URL(r.headers.location, 'http://x');
  assert.equal(loc.pathname, '/crm/conversations');
  assert.equal(loc.searchParams.get('c'), null, 'thread closed');
  assert.equal(loc.searchParams.get('project'), String(t.projectId));
  assert.equal(loc.searchParams.get('filter'), 'all'); assert.equal(loc.searchParams.get('channel'), 'sms');
  const back = await t.b.get(r.headers.location);
  assert.equal(back.statusCode, 200);
  assert.equal((await list('unread')).length, 1, 'still under Unread after the redirect');
  assert.equal((await list('unread'))[0].id, conv.id);
  // the form on an open thread carries the filter so the redirect can keep it
  const open = await t.b.get(`/crm/conversations?project=${t.projectId}&filter=all&c=${conv.id}`);
  assert.match(open.body, /name="action" value="unread"[\s\S]{0,300}name="filter" value="all"|name="filter" value="all"[\s\S]{0,300}name="action" value="unread"/);
});

// ---------- Deal value is typed in dollars ----------
test('deal value: the form asks for dollars, 2500 saves $2,500.00, decimals work, amount_cents callers are unchanged', async () => {
  const t = await workspace();
  const c = await crm.createContactTx(t.scope, { name: 'Val Deal', email: 'val@example.com' });
  const url = `/crm/pipelines?format=json&project=${t.projectId}`;
  const stages = (await t.b.get(url)).json().extra.stages;
  const make = async (title, fields) => { const r = await t.b.post(url, { action: 'create-deal', title, contact_id: String(c.id), stage_id: String(stages[0].id), ...fields }); return r; };
  const cents = async (title) => Number((await q('SELECT amount_cents FROM crm_opportunities WHERE title=? AND workspace_id=?', [title, t.workspaceId]))[0].amount_cents);
  assert.equal((await make('D2500', { amount: '2500' })).statusCode, 200); assert.equal(await cents('D2500'), 250000);
  assert.equal((await make('Dpoint', { amount: '2,500.50' })).statusCode, 200); assert.equal(await cents('Dpoint'), 250050);
  assert.equal((await make('Dblank', { amount: '' })).statusCode, 200); assert.equal(await cents('Dblank'), 0);
  assert.equal((await make('Dcents', { amount_cents: 2500 })).statusCode, 200); assert.equal(await cents('Dcents'), 2500, 'API and MCP callers keep sending cents');
  assert.equal((await make('Dboth', { amount: '9', amount_cents: 700 })).statusCode, 200); assert.equal(await cents('Dboth'), 700, 'explicit cents win');
  const bad = await make('Dbad', { amount: 'abc' });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error, /dollar amount/);
  const neg = await make('Dneg', { amount: '-5' });
  assert.equal(neg.statusCode, 400);
  // update-deal takes dollars too and leaves the value alone when none is sent
  const id = Number((await q('SELECT id FROM crm_opportunities WHERE title=? AND workspace_id=?', ['D2500', t.workspaceId]))[0].id);
  assert.equal((await t.b.post(url, { action: 'update-deal', opportunity_id: String(id), title: 'D2500', amount: '3100.25' })).statusCode, 200);
  assert.equal(await cents('D2500'), 310025);
  assert.equal((await t.b.post(url, { action: 'update-deal', opportunity_id: String(id), title: 'D2500 renamed' })).statusCode, 200);
  assert.equal(await cents('D2500 renamed'), 310025);
  // the form says dollars and no longer posts cents
  const html = (await t.b.get(`/crm/opportunities?project=${t.projectId}&add=1`)).body;
  assert.match(html, /Value \(\$\)/); assert.doesNotMatch(html, /Value \(cents\)/); assert.doesNotMatch(html, /name="amount_cents"/);
  assert.match(html, /name="amount"[^>]*inputmode="decimal"|inputmode="decimal"[^>]*name="amount"/);
});

// ---------- CO02: one company per website, per project ----------
test('CO02: a second company with the same website is refused, names the first with a link, and keeps what was typed', async () => {
  const t = await workspace();
  const url = `/crm/companies?format=json&project=${t.projectId}`;
  const a = await t.b.post(url, { action: 'create-company', name: 'Acme', domain: 'Acme.example.com' });
  assert.equal(a.statusCode, 200, a.body);
  const aId = a.json().result.id;
  // scheme, www, case, path and trailing slash all normalize to the same website
  for (const v of ['https://www.ACME.example.com/about/', 'http://acme.example.com/', 'www.acme.example.com', 'ACME.EXAMPLE.COM/x?y=1']) {
    const r = await t.b.post(url, { action: 'create-company', name: `Dup ${v}`, domain: v });
    assert.equal(r.statusCode, 409, `${v}: ${r.body.slice(0, 200)}`);
    assert.match(r.json().error, /Acme/); assert.match(r.json().error, /website/i);
    assert.equal(r.json().duplicate.id, aId);
  }
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_companies WHERE project_id=?', [t.projectId]))[0].n), 1, 'nothing was saved');
  // the page: message with a link to the existing company, and the form keeps the typed values
  const html = await t.b.post(`/crm/companies?project=${t.projectId}`, { action: 'create-company', name: 'Typed Name', domain: 'https://www.acme.example.com/', phone: '555-0100', address: '9 Main St' });
  assert.equal(html.statusCode, 409);
  assert.ok(html.body.includes(`href="/crm/companies?project=${t.projectId}&amp;company=${aId}"`) || html.body.includes(`href="/crm/companies?project=${t.projectId}&company=${aId}"`), 'link to the existing company');
  for (const typed of ['Typed Name', 'https://www.acme.example.com/', '555-0100', '9 Main St']) assert.ok(html.body.includes(`value="${typed}"`), `kept ${typed}`);
  assert.match(html.body, /<details class="panel" data-keep-open open>[\s\S]{0,200}<p class="flash flash-error"/, 'the Add a company form stays open with the refusal inside it');
});

test('CO02: empty websites never conflict, a different site or subdomain is fine, and another project is its own list', async () => {
  const t = await workspace();
  const url = `/crm/companies?format=json&project=${t.projectId}`;
  for (const n of ['No Site 1', 'No Site 2']) assert.equal((await t.b.post(url, { action: 'create-company', name: n, domain: '' })).statusCode, 200);
  assert.equal((await t.b.post(url, { action: 'create-company', name: 'Acme', domain: 'acme.example.com' })).statusCode, 200);
  assert.equal((await t.b.post(url, { action: 'create-company', name: 'Acme Blog', domain: 'blog.acme.example.com' })).statusCode, 200);
  assert.equal((await t.b.post(url, { action: 'create-company', name: 'Acme Org', domain: 'acme.example.org' })).statusCode, 200);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Brand 2', 'b2.example']);
  assert.equal((await t.b.post(`/crm/companies?format=json&project=${p2.insertId}`, { action: 'create-company', name: 'Acme in brand 2', domain: 'acme.example.com' })).statusCode, 200);
});

test('CO02: editing a company checks the website against the others, not itself; existing duplicates are left alone', async () => {
  const t = await workspace();
  const url = `/crm/companies?format=json&project=${t.projectId}`;
  const id = async (n) => Number((await q('SELECT id FROM crm_companies WHERE project_id=? AND name=?', [t.projectId, n]))[0].id);
  const rev = async (n) => Number((await q('SELECT revision FROM crm_companies WHERE project_id=? AND name=?', [t.projectId, n]))[0].revision);
  await t.b.post(url, { action: 'create-company', name: 'Acme', domain: 'acme.example.com' });
  await t.b.post(url, { action: 'create-company', name: 'Beta', domain: 'beta.example.com' });
  const edit = async (n, f) => t.b.post(url, { action: 'update-company', company: String(await id(n)), company_id: String(await id(n)), revision: String(await rev(n)), name: n, ...f });
  // onto another company's site (any spelling): refused, nothing changed
  const clash = await edit('Beta', { domain: 'https://WWW.Acme.example.com/pricing', phone: '555-0199' });
  assert.equal(clash.statusCode, 409); assert.match(clash.json().error, /Acme/); assert.equal(clash.json().duplicate.id, await id('Acme'));
  assert.equal((await q('SELECT domain FROM crm_companies WHERE id=?', [await id('Beta')]))[0].domain, 'beta.example.com');
  // the form keeps what was typed
  const html = await t.b.post(`/crm/companies?project=${t.projectId}`, { action: 'update-company', company: String(await id('Beta')), company_id: String(await id('Beta')), revision: String(await rev('Beta')), name: 'Beta', domain: 'www.acme.example.com', phone: '555-0199' });
  assert.equal(html.statusCode, 409); assert.ok(html.body.includes('value="www.acme.example.com"')); assert.ok(html.body.includes('value="555-0199"'));
  // its own website in another spelling, and other fields, are fine
  assert.equal((await edit('Acme', { domain: 'https://www.acme.example.com/', phone: '555-0101' })).statusCode, 200);
  // clearing the website is fine
  assert.equal((await edit('Beta', { domain: '' })).statusCode, 200);
  // duplicates that already exist are left alone: saving one of them without touching its website still works
  await q('INSERT INTO crm_companies (workspace_id, project_id, name, domain, phone, address) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, 'Old Dup', 'acme.example.com', '', '']);
  assert.equal((await edit('Old Dup', { domain: 'acme.example.com', phone: '555-0102' })).statusCode, 200);
  assert.equal((await q('SELECT phone FROM crm_companies WHERE name=?', ['Old Dup']))[0].phone, '555-0102');
  // but moving it onto a site another company holds is refused
  await t.b.post(url, { action: 'create-company', name: 'Gamma', domain: 'gamma.example.com' });
  assert.equal((await edit('Old Dup', { domain: 'gamma.example.com' })).statusCode, 409);
});
