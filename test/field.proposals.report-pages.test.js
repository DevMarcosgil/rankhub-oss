// test/field.proposals.report-pages.test.js - Roofr lane 4 (migration 259, field_proposals.report_pages): choose which measure-report
// pages go into the proposal PDF. NULL keeps the standard pages; a list draws exactly those pages; the ventilation page is only
// there when ticked (or switched on in the measure's report options); a draft only; scoped like every proposal write.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r4-pages-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const M = await import('../src/field/measure.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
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
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
const pageCount = async (buf) => (await PDFDocument.load(buf)).getPageCount();
async function text(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map((page) => { const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map((ref) => { const st = d.context.lookup(ref); const raw = Buffer.from(st.contents); return (String(st.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n'); }).join('\n');
}
const hex = (s) => Buffer.from(s, 'latin1').toString('hex').toUpperCase();

async function setup(email) {
  const a = await tenant(email);
  const f = await seedRoofr(a); // a final typed-totals measure: cover, diagram, totals and materials pages (no facets)
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  return { a, f, made };
}

test('default (NULL): the standard report pages, no ventilation; picking pages renders exactly those; all six standard pages ticked stores NULL again', async () => {
  const { a, made } = await setup('pages-a@example.com');
  const v0 = await proposals.readProposal(a.scope, made.id);
  assert.equal(v0.report_pages, null); assert.equal(v0.attach_report, true);
  const full = await proposals.reportBytes(a.scope, v0);
  assert.equal(await pageCount(full), 4, 'cover + diagram + totals + materials for a typed measure');
  const r1 = await proposals.updateProposal(a.scope, { id: made.id, revision: v0.revision, report_pages: ['', 'cover', 'totals'] });
  const v1 = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual(v1.report_pages, ['cover', 'totals']); assert.equal(v1.revision, r1.revision);
  const two = await proposals.reportBytes(a.scope, v1);
  assert.equal(await pageCount(two), 2);
  assert.ok((await text(two)).includes(hex('Roof measurement report')));
  const v2 = await proposals.readProposal(a.scope, made.id);
  await proposals.updateProposal(a.scope, { id: made.id, revision: v2.revision, report_pages: 'cover,diagram,facets,totals,structures,materials' });
  assert.equal((await proposals.readProposal(a.scope, made.id)).report_pages, null, 'every standard page = the default');
});

test('ventilation: only when ticked on the proposal or switched on in the measure options', async () => {
  const { a, f, made } = await setup('pages-vent@example.com');
  const v0 = await proposals.readProposal(a.scope, made.id);
  await proposals.updateProposal(a.scope, { id: made.id, revision: v0.revision, report_pages: ['cover', 'ventilation'] });
  const v1 = await proposals.readProposal(a.scope, made.id);
  const withVent = await proposals.reportBytes(a.scope, v1);
  assert.equal(await pageCount(withVent), 2);
  assert.ok((await text(withVent)).includes(hex('Attic ventilation')));
  // measure-level switch: NULL pages follow it
  await proposals.updateProposal(a.scope, { id: made.id, revision: v1.revision, report_pages: 'cover,diagram,facets,totals,structures,materials' });
  const v2 = await proposals.readProposal(a.scope, made.id);
  assert.equal(await pageCount(await proposals.reportBytes(a.scope, v2)), 4);
  await M.setReportOptions(a.scope, { id: f.measure_id, ventilation: '1' });
  assert.equal(await pageCount(await proposals.reportBytes(a.scope, v2)), 5, 'ventilation page added by the measure option');
  await M.setReportOptions(a.scope, { id: f.measure_id, ventilation: '0' });
  assert.equal(await pageCount(await proposals.reportBytes(a.scope, v2)), 4);
});

test('refusals: unknown page, none chosen while the report is attached, a sent proposal, a stale revision, another tenant', async () => {
  const { a, made } = await setup('pages-bad@example.com');
  const v0 = await proposals.readProposal(a.scope, made.id);
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: v0.revision, report_pages: ['cover', 'nope'] }), { statusCode: 400, message: /Unknown report page/ });
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: v0.revision, report_pages: [''] }), { statusCode: 400, message: /Choose at least one report page/ });
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: v0.revision + 5, report_pages: ['cover'] }), { statusCode: 409 });
  const ok1 = await proposals.updateProposal(a.scope, { id: made.id, revision: v0.revision, report_pages: ['cover'], attach_report: '0' });
  assert.equal((await proposals.readProposal(a.scope, made.id)).attach_report, false);
  assert.equal(await proposals.reportBytes(a.scope, await proposals.readProposal(a.scope, made.id)), null, 'report not attached');
  // empty list while NOT attaching is fine and clears the choice
  await proposals.updateProposal(a.scope, { id: made.id, revision: ok1.revision, report_pages: [''] });
  assert.equal((await proposals.readProposal(a.scope, made.id)).report_pages, null);
  const b = await tenant('pages-other@example.com');
  await assert.rejects(proposals.updateProposal(b.scope, { id: made.id, revision: 1, report_pages: ['cover'] }), { statusCode: 404 });
  await q("UPDATE field_proposals SET status='sent' WHERE id=?", [made.id]);
  const cur = await proposals.readProposal(a.scope, made.id);
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: cur.revision, report_pages: ['cover'] }), { statusCode: 409 });
});

test('the proposal page offers the picker on a draft and keeps the choice', async () => {
  const { a, made } = await setup('pages-ui@example.com');
  const v0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: v0.revision, attach_report: '1', report_pages: ['', 'cover', 'materials'] });
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Report pages in the proposal PDF/);
  assert.match(page.body, /name="report_pages" value="cover" checked/); assert.match(page.body, /name="report_pages" value="materials" checked/);
  assert.doesNotMatch(page.body, /name="report_pages" value="totals" checked/);
  assert.doesNotMatch(page.body, /name="report_pages" value="ventilation" checked/);
});
