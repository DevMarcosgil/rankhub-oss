// test/r11-crm.invoice.test.js — r11 CRM track (2026-10-05), BQ-04: one-click invoice from a signed proposal (lines
// copied, link back, totals equal the signed option to the cent, once per proposal, money gates unchanged) and
// server-built PDFs for estimates / invoices at /d/<token>.pdf, /d/<token>?format=pdf and the Payments page (drafts never
// public). Fixture names and addresses are fake.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r11crm-inv-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');
const proposals = await import('../src/field/proposals.js');
const pay = await import('../src/crm/payments.js');
const team = await import('../src/field/team.js');
const { documentPdf } = await import('../src/crm/invoice-pdf.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (kit, tool, extra = '') => `/${kit}/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url('field', tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url('field', tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const pays = (payload) => b.post(url('crm', 'payments'), payload);
  const payPage = async (extra = '') => { const r = await b.get(url('crm', 'payments', extra)); return r; };
  return { b, read, act, must, pays, payPage, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS crm invoice' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-invoice.example']);
  return client(userId, workspaceId, p.insertId);
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Mel Member', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
async function signedProposal(t, f, { option = 'better' } = {}) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id, tax_pct: '6' });
  await proposals.updateProposal(t.scope, { id: made.id, revision: 1, discount: '123.45', tax_pct: '6' });
  const sent = await proposals.sendProposal(t.scope, { id: made.id, revision: 2 });
  await proposals.signProposal(sent.public_path.slice(3), { ...SIGNER, option, signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  return proposals.readProposal(t.scope, made.id);
}
// The text a PDF draws: inflate each content stream and decode the hex strings pdf-lib writes for WinAnsi text.
const { inflateSync } = await import('node:zlib');
function textOf(bytes) {
  const raw = Buffer.from(bytes); const out = [];
  let at = 0;
  for (;;) {
    const s = raw.indexOf('stream', at); if (s < 0) break;
    let start = s + 6; if (raw[start] === 0x0d) start++; if (raw[start] === 0x0a) start++;
    const e = raw.indexOf('endstream', start); if (e < 0) break;
    let body = raw.subarray(start, e);
    try { body = inflateSync(body); } catch { /* not compressed */ }
    for (const m of body.toString('latin1').matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(m[1], 'hex').toString('latin1'));
    for (const m of body.toString('latin1').matchAll(/\(([^)]*)\)\s*Tj/g)) out.push(m[1]);
    at = e + 9;
  }
  return out.join(' | ');
}

test('BQ-04: Create invoice from a signed proposal copies the lines, links back, matches the signed total, runs once', async () => {
  const t = await tenant();
  const f = await seedRoofr(t);
  const p = await signedProposal(t, f);
  assert.equal(p.status, 'signed');
  const chosen = p.options.find(o => o.key === p.chosen_option);
  assert.ok(chosen.tax_cents > 0 && chosen.discount_cents === 12345, 'fixture carries tax and a discount');

  // The Invoices tab lists it as ready to invoice.
  const before = (await t.payPage('&tab=invoices')).json();
  const ready = before.extra.signedProposals.find(x => x.id === p.id);
  assert.ok(ready && !ready.invoice); assert.equal(ready.total_cents, chosen.total_cents);
  const html = await t.b.get(`/crm/payments?project=${t.projectId}&tab=invoices`);
  assert.match(html.body, /Signed proposals ready to invoice/); assert.match(html.body, /Create invoice/);

  const r = await t.pays({ action: 'invoice-from-proposal', proposal_id: p.id });
  assert.equal(r.statusCode, 200, r.body);
  const made = r.json().result;
  assert.equal(made.existed, false);
  const inv = await pay.readDocument(t.scope, made.id);
  assert.equal(inv.kind, 'invoice'); assert.equal(inv.status, 'draft');
  assert.equal(Number(inv.total_cents), chosen.total_cents, 'invoice total = signed total');
  assert.equal(Number(inv.subtotal_cents), chosen.subtotal_cents);
  assert.equal(Number(inv.discount_cents), chosen.discount_cents);
  assert.equal(Number(inv.tax_cents), chosen.tax_cents);
  assert.equal(inv.lines.length, chosen.lines.length, 'every line copied');
  assert.deepEqual(inv.lines.map(l => Number(l.line_total_cents)), chosen.lines.map(l => l.line_total_cents));
  assert.equal(Number(inv.field_job_id), f.job.id);
  assert.equal(Number(inv.source_document_id), p.document_id, 'linked back to the proposal');
  // The editor shows the link back and a PDF link.
  const page = (await t.payPage(`&tab=invoices&doc=${made.id}`)).json();
  assert.equal(page.extra.doc.source_proposal.id, p.id);
  assert.match(page.extra.doc.pdf_path, /\/crm\/export\/document\.pdf\?project=\d+&doc=\d+/);
  // Once per proposal.
  const again = (await t.pays({ action: 'invoice-from-proposal', proposal_id: p.id })).json().result;
  assert.deepEqual([again.id, again.existed], [made.id, true]);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE kind='invoice' AND source_document_id=?", [p.document_id])).n), 1);
  assert.equal((await t.payPage('&tab=invoices')).json().extra.signedProposals.find(x => x.id === p.id).invoice.id, made.id);

  // Draft PDF: staff yes, public no.
  const staffPdf = await t.b.get(`/crm/export/document.pdf?project=${t.projectId}&doc=${made.id}`);
  assert.equal(staffPdf.statusCode, 200); assert.match(staffPdf.headers['content-type'], /application\/pdf/);
  assert.equal(staffPdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  const anon = createBrowser(app);
  const invTok = (await docPath(inv)).slice(3); // hashed links (migration 253)
  assert.equal((await anon.get(`/d/${invTok}?format=pdf`)).statusCode, 404, 'a draft has no public PDF');
  // Issue it: the public PDF opens, has one page per its lines and shows the signed total.
  await pay.finalize(t.scope, { document_id: made.id });
  const pub = await anon.get(`/d/${invTok}?format=pdf`);
  assert.equal(pub.statusCode, 200, pub.body); assert.match(pub.headers['content-type'], /application\/pdf/);
  const doc = await PDFDocument.load(pub.rawPayload);
  assert.ok(doc.getPageCount() >= 1);
  assert.match(doc.getTitle(), /^Invoice INV-|^Invoice /);
  assert.match(textOf(pub.rawPayload), new RegExp(pay.money(chosen.total_cents).replace(/[$.]/g, '\\$&')), 'the PDF prints the signed total');
  // Signed-in staff can also use /d/<token>.pdf.
  const dotPdf = await t.b.get(`/d/${invTok}.pdf`);
  assert.equal(dotPdf.statusCode, 200); assert.equal(dotPdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await anon.get(`/d/${'0'.repeat(32)}?format=pdf`)).statusCode, 404);
});

test('BQ-04: refusals and money gates: unsigned proposal, role without money.edit or money.view, estimate PDF', async () => {
  const t = await tenant();
  const f = await seedRoofr(t);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const draft = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const refused = await t.pays({ action: 'invoice-from-proposal', proposal_id: draft.id });
  assert.equal(refused.statusCode, 409); assert.match(refused.json().error, /signed/);
  const p = await signedProposal(t, f);
  const viewer = await member(t, 'viewer@example.com', ['jobs.view', 'money.view']);
  const noEdit = await viewer.pays({ action: 'invoice-from-proposal', proposal_id: p.id });
  assert.equal(noEdit.statusCode, 403, 'money.edit needed'); assert.match(noEdit.json().error, /money\.edit/);
  const noMoney = await member(t, 'crew@example.com', ['jobs.view']);
  assert.equal((await noMoney.b.get(`/crm/export/document.pdf?project=${t.projectId}&doc=1`)).statusCode, 403, 'no money.view, no PDF');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE kind='invoice'")).n), 0);

  // An estimate built on the Payments page gets the same PDF.
  const c = await one('SELECT contact_id FROM field_jobs WHERE id=?', [f.job.id]);
  const est = await pay.createDocument(t.scope, { kind: 'estimate', contact_id: c.contact_id, title: 'Gutter guards' });
  await pay.addLine(t.scope, { document_id: est.id, description: 'Gutter guard, 5 in', quantity: '120', unit: 'lf', unit_price: '7.25' });
  await pay.finalize(t.scope, { document_id: est.id });
  const view = await pay.readDocument(t.scope, est.id);
  const bytes = await documentPdf(view);
  const loaded = await PDFDocument.load(bytes);
  assert.match(loaded.getTitle(), /^Estimate EST-|^Estimate /);
  assert.match(textOf(bytes), /\$870\.00/);
  assert.deepEqual(Buffer.from(await documentPdf(view)), Buffer.from(bytes), 'deterministic bytes');
  const viewTok = (await docPath(view)).slice(3);
  const pub = await createBrowser(app).get(`/d/${viewTok}?format=pdf`);
  assert.equal(pub.statusCode, 200);
  // The public page links the PDF.
  const pageHtml = await createBrowser(app).get(`/d/${viewTok}`);
  assert.match(pageHtml.body, new RegExp(`/d/${viewTok}\\?format=pdf`));
});
