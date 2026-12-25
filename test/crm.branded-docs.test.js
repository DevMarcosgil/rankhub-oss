// test/crm.branded-docs.test.js — branded estimates and invoices (2026-10-05): the company header like our bid PDFs on
// the public /d/<token> page and the server-built PDF. The header shows the document's own project's company (not
// another project's) and the document type; totals are the stored cents, unchanged; a role without money.view still
// gets nothing; the public accept / decline still works. Fixture names, phones and addresses are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const pay = await import('../src/crm/payments.js');
const team = await import('../src/field/team.js');
const { documentPdf } = await import('../src/crm/invoice-pdf.js');
const { documentBrand, contactLine } = await import('../src/crm/doc-brand.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(workspaceId, userId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool) => `/crm/${tool}?format=json&project=${projectId}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { b, act, must, workspaceId, userId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS branded docs' });
  const p1 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', 'https://acme-roofing.example/']);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Bluegrass Repairs', 'bluegrass-repairs.example']);
  return { a: client(workspaceId, userId, p1.insertId), b: client(workspaceId, userId, p2.insertId) };
}
// The text a PDF draws (pdf-lib writes WinAnsi text as hex strings).
function textOf(bytes) {
  const raw = Buffer.from(bytes); const out = []; let at = 0;
  for (;;) {
    const s = raw.indexOf('stream', at); if (s < 0) break;
    let start = s + 6; if (raw[start] === 0x0d) start++; if (raw[start] === 0x0a) start++;
    const e = raw.indexOf('endstream', start); if (e < 0) break;
    let body = raw.subarray(start, e);
    try { body = inflateSync(body); } catch { /* not compressed */ }
    for (const m of body.toString('latin1').matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(m[1], 'hex').toString('latin1'));
    at = e + 9;
  }
  return out.join(' | ');
}
const esc = (s) => s.replace(/[$.()*+?[\]^{}|\\]/g, '\\$&');
const money = (c) => pay.money(c);

test('header: each document carries its own project company, contact line, document type and checks-payable line', async () => {
  const { a, b } = await tenant();
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing Co', business_phone: '(555) 010-2000', tax_rate: '6', doc_contact_name: 'Pat Example', doc_payable_to: 'All checks should be made out to Acme Roofing Co.' });
  const c = await a.must('contacts', { action: 'create', name: 'Lee Sample', email: 'lee@example.com' });
  const job = await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)", [a.workspaceId, a.projectId, '26-01-Sample', '100 Test Ln, Testville, KY 40000', c.id]);
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Shutter repair', field_job_id: job.insertId });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Remove swelled portion and trim', quantity: '1', unit_price: '350' });
  await a.must('payments', { action: 'finalize', document_id: est.id });
  const doc = await pay.readDocument(a.scope, est.id);

  const page = await createBrowser(app).get((await docPath(doc)));
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /class="docb-name">Acme Roofing Co</);
  assert.match(page.body, /class="docb-type">Estimate</);
  assert.match(page.body, /Pat Example · \(555\) 010-2000 · acme-roofing\.example/, 'contact line: person · phone · website');
  assert.match(page.body, /Billed to/); assert.match(page.body, /Lee Sample/);
  assert.match(page.body, /Project Location: 100 Test Ln, Testville, KY 40000/);
  assert.match(page.body, /<dt>Estimate No\.<\/dt><dd>26-01-Sample<\/dd>/); // 145: a document on a job is numbered by the job ID
  assert.match(page.body, /<dt>Job<\/dt><dd>26-01-Sample<\/dd>/);
  assert.match(page.body, /Terms and conditions/); assert.match(page.body, /All checks should be made out to Acme Roofing Co\./);
  assert.match(page.body, /class="docb-foot">Acme Roofing Co · Pat Example/);
  assert.doesNotMatch(page.body, /Bluegrass/, 'never the other project');

  const brand = await documentBrand(doc);
  assert.equal(brand.name, 'Acme Roofing Co'); assert.equal(brand.website, 'acme-roofing.example'); assert.equal(brand.job.code, '26-01-Sample');
  assert.equal(contactLine(brand), 'Pat Example  ·  (555) 010-2000  ·  acme-roofing.example');
  const text = textOf(await documentPdf(doc, brand));
  for (const s of ['ACME ROOFING CO', 'ESTIMATE', 'BILLED TO', 'Lee Sample', 'Project Location: 100 Test Ln', 'LINE ITEMS', 'TOTAL', '$350.00', 'TERMS AND CONDITIONS', 'All checks should be made out to Acme Roofing Co.', 'Page 1 of 1']) {
    assert.ok(text.includes(s), `PDF shows ${s}`);
  }
  assert.ok(!/Bluegrass/.test(text));

  // Project B has no business name or settings: its own project name and domain, the default checks line.
  const cb = await b.must('contacts', { action: 'create', name: 'Kim Other' });
  const inv = await b.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: cb.id, title: 'Gutter fix' });
  await b.must('payments', { action: 'add-line', document_id: inv.id, description: 'Gutter', quantity: '1', unit_price: '100' });
  await b.must('payments', { action: 'finalize', document_id: inv.id });
  const invDoc = await pay.readDocument(b.scope, inv.id);
  const bb = await documentBrand(invDoc);
  assert.equal(bb.name, 'Bluegrass Repairs'); assert.equal(bb.website, 'bluegrass-repairs.example');
  assert.equal(bb.payable_to, 'All checks should be made out to Bluegrass Repairs.'); assert.equal(bb.job, null);
  const pb = await createBrowser(app).get((await docPath(invDoc)));
  assert.match(pb.body, /class="docb-name">Bluegrass Repairs</); assert.match(pb.body, /class="docb-type">Invoice</);
  assert.doesNotMatch(pb.body, /Acme/);
  assert.ok(textOf(await documentPdf(invDoc, bb)).includes('INVOICE'));

  // A job that belongs to another customer never puts its address on this paper.
  const other = await a.must('contacts', { action: 'create', name: 'Someone Else' });
  const est2 = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: other.id });
  await q('UPDATE crm_documents SET field_job_id=? WHERE id=?', [job.insertId, est2.id]);
  assert.equal((await documentBrand(await pay.readDocument(a.scope, est2.id))).job, null);

  // The settings form shows and keeps the two fields; an older form post without them does not wipe them.
  const html = await a.b.get(`/crm/payments?project=${a.projectId}&tab=settings`);
  assert.match(html.body, /name="doc_payable_to" value="All checks should be made out to Acme Roofing Co\."/);
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing Co', tax_rate: '6' });
  assert.equal((await documentBrand(doc)).contact_name, 'Pat Example');
});

test('totals: subtotal, tax, total, paid and balance due print from the stored cents, unchanged', async () => {
  const { a } = await tenant();
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing Co', tax_rate: '6' });
  const c = await a.must('contacts', { action: 'create', name: 'Pat Payer' });
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Roof repair' });
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Shingles', quantity: '3.5', unit_price: '123.45' });
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Dumpster', quantity: '1', unit_price: '395', taxable: '0' });
  await a.must('payments', { action: 'finalize', document_id: inv.id });
  await a.must('payments', { action: 'record-payment', document_id: inv.id, amount: '200', method: 'check', request_key: randomUUID() });
  const before = await one('SELECT subtotal_cents, tax_cents, total_cents, paid_cents FROM crm_documents WHERE id=?', [inv.id]);
  const doc = await pay.readDocument(a.scope, inv.id);
  assert.equal(Number(doc.subtotal_cents), 43208 + 39500); assert.equal(Number(doc.tax_cents), 2592);
  const balance = Number(doc.total_cents) - Number(doc.paid_cents);
  const page = await createBrowser(app).get((await docPath(doc)));
  const text = textOf(await documentPdf(doc, await documentBrand(doc)));
  for (const cents of [doc.subtotal_cents, doc.tax_cents, doc.total_cents, doc.paid_cents, balance]) {
    assert.match(page.body, new RegExp(esc(money(cents))), `page shows ${money(cents)}`);
    assert.ok(text.includes(money(cents)), `PDF shows ${money(cents)}`);
  }
  for (const s of ['Subtotal', 'Tax (6.00%)', 'TOTAL', 'Paid', 'BALANCE DUE']) assert.ok(text.includes(s), `PDF label ${s}`);
  assert.match(page.body, /<dt class="docb-strong">Balance due<\/dt><dd class="docb-strong">/);
  assert.match(page.body, /Online payment is not available/, 'the no-online-payment note stays, under terms');
  assert.deepEqual(await one('SELECT subtotal_cents, tax_cents, total_cents, paid_cents FROM crm_documents WHERE id=?', [inv.id]), before, 'rendering writes nothing');
  // Same document and brand, same bytes.
  const brand = await documentBrand(doc);
  assert.deepEqual(Buffer.from(await documentPdf(doc, brand)), Buffer.from(await documentPdf(doc, brand)));
});

test('money gate: a role without money.view gets no PDF and no Payments page; long documents repeat the table header', async () => {
  const { a } = await tenant();
  const c = await a.must('contacts', { action: 'create', name: 'Lee Sample' });
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id });
  for (let i = 0; i < 70; i++) await pay.addLine(a.scope, { document_id: inv.id, description: `Line ${i + 1} with a longer description that wraps onto a second line of the table on paper`, quantity: '1', unit_price: '10' });
  await a.must('payments', { action: 'finalize', document_id: inv.id });
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Crew Member', 'member']);
  const role = await team.createRole(a.scope, { name: 'Crew', permissions: ['jobs.view'] });
  await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
  const crew = client(a.workspaceId, r.insertId, a.projectId);
  assert.equal((await crew.b.get(`/crm/export/document.pdf?project=${a.projectId}&doc=${inv.id}`)).statusCode, 403);
  const pagej = await crew.b.get(`/crm/payments?format=json&project=${a.projectId}&tab=settings`);
  assert.equal(pagej.statusCode, 403); assert.doesNotMatch(pagej.body, /\$700\.00/);

  const doc = await pay.readDocument(a.scope, inv.id);
  const bytes = await documentPdf(doc, await documentBrand(doc));
  const text = textOf(bytes);
  const pages = (text.match(/Page \d+ of (\d+)/) || [])[1];
  assert.ok(Number(pages) >= 2, 'multi-page');
  // Every page that carries line rows starts with the header (the last page may hold only the totals and terms).
  const headers = (text.match(/DESCRIPTION/g) || []).length;
  assert.ok(headers >= 2 && headers <= Number(pages), `the table header repeats on each page of lines (${headers} of ${pages})`);
  assert.ok(text.indexOf('Line 70 ') > text.lastIndexOf('DESCRIPTION'), 'the last lines sit under a repeated header');
  assert.ok(text.includes('$700.00'));
});

test('public page: accept and decline still work on the branded estimate', async () => {
  const { a } = await tenant();
  const c = await a.must('contacts', { action: 'create', name: 'Lee Sample' });
  const mk = async () => {
    const e = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id });
    await a.must('payments', { action: 'add-line', document_id: e.id, description: 'Inspection', quantity: '1', unit_price: '150' });
    await a.must('payments', { action: 'finalize', document_id: e.id });
    return pay.readDocument(a.scope, e.id);
  };
  const e1 = await mk(); const e2 = await mk();
  const v = createBrowser(app);
  const page = await v.get((await docPath(e1)));
  assert.match(page.body, /Accept estimate/); assert.match(page.body, /name="answer" value="declined"/);
  const acc = await v.post((await docPath(e1)), { answer: 'accepted' }, { accept: 'application/json' });
  assert.equal(acc.statusCode, 200, acc.body); assert.equal(acc.json().status, 'accepted');
  assert.doesNotMatch((await v.get((await docPath(e1)))).body, /Accept estimate/, 'decided: no buttons');
  const dec = await v.post((await docPath(e2)), { answer: 'declined' });
  assert.ok([200, 302, 303].includes(dec.statusCode), dec.body);
  assert.equal((await pay.readDocument(a.scope, e2.id)).status, 'declined');
  assert.match((await v.get((await docPath(e2)))).body, /class="docb-type">Estimate</);
});

test('phone: the branded invoice page fits 390px with no sideways scroll', { skip: fs.existsSync(DEFAULT_CHROME) ? false : 'Chrome not found' }, async () => {
  const { a } = await tenant();
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing and Exterior Restoration Company', business_phone: '(555) 010-2000', doc_contact_name: 'Pat Example' });
  const c = await a.must('contacts', { action: 'create', name: 'Lee Sample', email: 'a-very-long-email-address-for-testing@example.com' });
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Full roof replacement with gutters' });
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Architectural shingles, installed with synthetic underlayment and ice and water shield', quantity: '24.5', unit_price: '425' });
  await a.must('payments', { action: 'finalize', document_id: inv.id });
  const doc = await pay.readDocument(a.scope, inv.id);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    const m = await phone.open(base + (await docPath(doc)));
    assert.equal(m.overflow, false, `page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
  } finally { await phone.close(); }
});
