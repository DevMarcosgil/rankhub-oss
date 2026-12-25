// test/field.plan.store.test.js - plan takeoff store (migration 335, src/field/plan.js): open, page status, scale, markups,
// totals, drafts and delete. Same harness as test/field.measure.store.test.js; documents go through documents.uploadDocument.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-store-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const P = await import('../src/field/plan.js');
const S = await import('../src/field/plan-scale.js');
const documents = await import('../src/field/documents.js');
const files = await import('../src/field/files.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
const VP = 'abcdefghijklmnop';

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Plan Job' });
  return { workspaceId, userId, projectId: p.insertId, scope, job };
}
async function upload(t, buffer, filename = 'plans.pdf', mimetype = 'application/pdf', jobId = t.job.id) {
  const r = await documents.uploadDocument(t.scope, { job_id: jobId, file: { upload: true, filename, mimetype, buffer } });
  return r.ids[0];
}
async function openTwo(t) {
  const document_id = await upload(t, TWO);
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id });
  const st = await P.planStatus(t.scope, { measure_id: o.measure_id });
  return { document_id, ...o, pages: st.pages, revision: st.revision };
}
const mk = (type, vertices_pt, extra = {}) => ({ type, subject: 'Roof', label: '', color: '#2563eb', vertices_pt, ...extra });
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} +/- ${tol}, got ${a}`);
const curRev = async id => Number((await one('SELECT revision FROM field_measures WHERE id=?', [id])).revision);
const rejects = (p, status, re) => assert.rejects(p, e => { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return true; });

test('openPlan creates one plan measure with 2 queued pages; the second call returns it unchanged', async () => {
  const t = await tenant('p1@example.com');
  const document_id = await upload(t, TWO);
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id });
  assert.equal(o.created, true); assert.equal(o.pages, 2);
  const row = await one('SELECT * FROM field_measures WHERE id=?', [o.measure_id]);
  assert.equal(row.source, 'plan'); assert.equal(row.status, 'draft'); assert.equal(Number(row.revision), 1);
  assert.equal(Number(row.created_by), t.userId);
  const m = M.hydrate(row);
  assert.deepEqual(m.facets, []); assert.deepEqual(m.edges, []);
  const pages = await q('SELECT * FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [o.measure_id]);
  assert.deepEqual(pages.map(p => [p.page_no, p.status]), [[1, 'queued'], [2, 'queued']]);
  assert.equal(Number(pages[0].document_id), document_id);
  assert.deepEqual(m.plan, { document_id, page_ids: pages.map(p => Number(p.id)), units: 'ftin' });
  for (const k of M.MEASURE_KEYS) assert.equal(m.totals[k], 0, k);
  assert.deepEqual(m.totals.plan, { by_subject: [], length_ft: 0, area_sqft: 0, count: 0, pages: 0 });
  const vps = JSON.parse(JSON.stringify(pages[0].pdf_viewports));
  assert.equal(vps[0].id, VP);
  const again = await P.openPlan(t.scope, { job_id: t.job.id, document_id });
  assert.deepEqual(again, { measure_id: o.measure_id, created: false, pages: 2 });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_measures WHERE source='plan'")).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_pages')).n), 2);
});

test('openPlan refuses a 201-page PDF with 413 and creates nothing; a non-PDF and another job\'s document are refused', async () => {
  const t = await tenant('p2@example.com');
  const big = await PDFDocument.create();
  for (let i = 0; i < 201; i++) big.addPage([200, 200]);
  const document_id = await upload(t, Buffer.from(await big.save()), 'big.pdf');
  await rejects(P.openPlan(t.scope, { job_id: t.job.id, document_id }), 413, /201 pages/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measures')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_pages')).n), 0);
  const txt = await upload(t, Buffer.from('hello plan'), 'notes.txt', 'text/plain');
  await rejects(P.openPlan(t.scope, { job_id: t.job.id, document_id: txt }), 400, /PDF/);
  const other = await field.createJobTx(t.scope, { customer_name: 'Other' });
  const doc2 = await upload(t, TWO, 'other.pdf', 'application/pdf', other.id);
  await rejects(P.openPlan(t.scope, { job_id: t.job.id, document_id: doc2 }), 404);
  await rejects(P.openPlan(t.scope, { job_id: t.job.id, document_id: 999999 }), 404);
});

test('openPlan: another workspace cannot open or read the plan', async () => {
  const a = await tenant('p3a@example.com');
  const b = await tenant('p3b@example.com');
  const o = await openTwo(a);
  await rejects(P.openPlan(b.scope, { job_id: a.job.id, document_id: o.document_id }), 404);
  await rejects(P.planStatus(b.scope, { measure_id: o.measure_id }), 404);
  await rejects(P.listPlanMarkups(b.scope, { measure_id: o.measure_id }), 404);
});

test('planStatus lists pages in order with raster and thumb URLs only when ready; a non-plan measure is a 400', async () => {
  const t = await tenant('p4@example.com');
  const o = await openTwo(t);
  assert.deepEqual(o.pages.map(p => [p.page_no, p.status, p.raster_url, p.thumb_url]), [[1, 'queued', null, null], [2, 'queued', null, null]]);
  await q("UPDATE field_plan_pages SET status='ready' WHERE id=?", [o.pages[0].id]);
  await q("UPDATE field_plan_pages SET status='failed', error='boom' WHERE id=?", [o.pages[1].id]);
  const st = await P.planStatus(t.scope, { measure_id: o.measure_id });
  assert.equal(st.pages[0].raster_url, `/field/plan/page/${o.pages[0].id}/raster.jpg`);
  assert.equal(st.pages[0].thumb_url, `/field/plan/page/${o.pages[0].id}/thumb.jpg`);
  assert.equal(st.pages[1].raster_url, null); assert.equal(st.pages[1].error, 'boom');
  const roof = await M.createMeasure(t.scope, { job_id: t.job.id });
  await rejects(P.planStatus(t.scope, { measure_id: roof.id }), 400, /plan takeoff/);
});

test('requeueFailedPages sets failed pages back to queued and clears the error', async () => {
  const t = await tenant('p5@example.com');
  const o = await openTwo(t);
  await q("UPDATE field_plan_pages SET status='failed', error='boom' WHERE id=?", [o.pages[1].id]);
  await q("UPDATE field_plan_pages SET status='ready' WHERE id=?", [o.pages[0].id]);
  assert.deepEqual(await P.requeueFailedPages(t.scope, { measure_id: o.measure_id }), { requeued: 1 });
  const st = await P.planStatus(t.scope, { measure_id: o.measure_id });
  assert.deepEqual(st.pages.map(p => [p.status, p.error]), [['ready', null], ['queued', null]]);
  assert.deepEqual(await P.requeueFailedPages(t.scope, { measure_id: o.measure_id }), { requeued: 0 });
});

test('setPageScale: pdf viewport, ratio (recomputes a length markup), points, and the refusals', async () => {
  const t = await tenant('p6@example.com');
  const o = await openTwo(t);
  const p1 = o.pages[0].id;
  const r1 = await P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'pdf', viewport_id: VP });
  near(r1.page.scale.ft_per_pt, 20 / 72, 1e-6, 'pdf viewport (the PDF reader rounds to 8 places)');
  assert.equal(r1.page.scale.method, 'pdf'); assert.equal(r1.page.scale.viewport_id, VP); assert.equal(r1.recomputed, 0);
  assert.equal(r1.page.scale.set_by, t.userId); assert.ok(r1.page.scale.set_at);
  let st = await P.planStatus(t.scope, { measure_id: o.measure_id });
  assert.equal(st.revision, o.revision + 1);
  const saved = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: st.revision, markups: [mk('length', [[0, 0], [72, 0]])] });
  near(saved.markups[0].value_ft, 20, 1e-3);
  const r2 = await P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'ratio', ratio_text: '1 in = 10 ft' });
  near(r2.page.scale.ft_per_pt, 10 / 72, 1e-9, 'ratio halves'); assert.equal(r2.recomputed, 1);
  const after = await P.listPlanMarkups(t.scope, { measure_id: o.measure_id, page_id: p1 });
  near(after.markups[0].value_ft, 10, 1e-6, 'recomputed length');
  const row = M.hydrate(await one('SELECT * FROM field_measures WHERE id=?', [o.measure_id]));
  near(row.totals.plan.length_ft, 10, 1e-6, 'totals follow the scale');
  const r3 = await P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'points', p1_pt: [0, 0], p2_pt: [72, 0], ref_len: 5, ref_unit: 'ft' });
  near(r3.page.scale.ft_per_pt, 5 / 72, 1e-9, 'points'); assert.equal(r3.page.scale.ref_unit, 'ft');
  await rejects(P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'pdf', viewport_id: 'nope' }), 400, /viewport/);
  await rejects(P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: o.pages[1].id, method: 'pdf', viewport_id: VP }), 400, /viewport/);
  await rejects(P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'ratio', ratio_text: 'nonsense' }), 400, /Could not read/);
  await rejects(P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'points', p1_pt: [0, 0], p2_pt: [0, 0], ref_len: 5, ref_unit: 'ft' }), 400);
  await rejects(P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'wat' }), 400);
  await rejects(P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: 999999, method: 'ratio', ratio_text: '1 in = 10 ft' }), 404);
});

test('setPageScale carries the revision: missing is 400, stale is 409 with server.revision and changes nothing, current is revision+1', async () => {
  const t = await tenant('p6b@example.com');
  const o = await openTwo(t);
  const p1 = o.pages[0].id;
  const base = { measure_id: o.measure_id, page_id: p1, method: 'ratio', ratio_text: '1 in = 10 ft' };
  await rejects(P.setPageScale(t.scope, base), 400, /revision/);
  // Another user saves first: the server moves to o.revision + 1.
  const other = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: o.revision, markups: [mk('length', [[0, 0], [72, 0]])] });
  await assert.rejects(P.setPageScale(t.scope, { ...base, revision: o.revision }), e => {
    assert.equal(e.statusCode, 409); assert.match(e.message, /changed/);
    assert.deepEqual(e.detail, { server: { revision: other.revision } });
    return true;
  });
  const page = await one('SELECT scale FROM field_plan_pages WHERE id=?', [p1]);
  assert.equal(page.scale, null, 'the stale scale wrote nothing');
  assert.equal(await curRev(o.measure_id), other.revision);
  const ok2 = await P.setPageScale(t.scope, { ...base, revision: other.revision });
  assert.equal(ok2.revision, other.revision + 1);
  assert.equal(await curRev(o.measure_id), other.revision + 1);
});

test('savePageMarkups: length 20 ft, area 400 sqft, count 3; totals match a fresh computation; roof keys stay 0', async () => {
  const t = await tenant('p7@example.com');
  const o = await openTwo(t);
  const p1 = o.pages[0].id;
  await P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'ratio', ratio_text: '1 in = 20 ft' });
  const rev = (await P.planStatus(t.scope, { measure_id: o.measure_id })).revision;
  const r = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: rev, markups: [
    mk('length', [[0, 0], [72, 0]], { subject: 'Eave', label: 'North eave' }),
    mk('area', [[0, 0], [72, 0], [72, 72], [0, 72]], { subject: 'Roof' }),
    mk('count', [[10, 10], [20, 20], [30, 30]], { subject: 'Vents', color: '#FF0000', appearance: { width: 2 } }),
  ] });
  assert.equal(r.revision, rev + 1);
  const by = Object.fromEntries(r.markups.map(m => [m.type, m]));
  near(by.length.value_ft, 20, 1e-6); assert.equal(by.length.value_sqft, null); assert.equal(by.length.count_n, null);
  near(by.area.value_sqft, 400, 1e-6); assert.equal(by.area.value_ft, null);
  assert.equal(by.count.count_n, 3); assert.equal(by.count.color, '#ff0000'); assert.deepEqual(by.count.appearance, { width: 2 });
  assert.equal(by.length.label, 'North eave'); assert.equal(by.length.author_user_id, t.userId);
  const fresh = S.totalsBySubject(r.markups);
  assert.deepEqual(r.totals.plan.by_subject, fresh.by_subject.map(s => ({ subject: s.subject, length_ft: Math.round(s.length_ft * 1000) / 1000, area_sqft: Math.round(s.area_sqft * 1000) / 1000, count: s.count })));
  near(r.totals.plan.length_ft, 20, 1e-6); near(r.totals.plan.area_sqft, 400, 1e-6); assert.equal(r.totals.plan.count, 3); assert.equal(r.totals.plan.pages, 1);
  for (const k of M.MEASURE_KEYS) assert.equal(r.totals[k], 0, `roof key ${k}`);
  assert.equal(r.totals.area_sqft, 0); assert.equal(r.totals.squares, 0);
  const row = M.hydrate(await one('SELECT * FROM field_measures WHERE id=?', [o.measure_id]));
  assert.deepEqual(row.totals, r.totals); assert.equal(row.revision, rev + 1);
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='measure' ORDER BY id DESC LIMIT 1", [t.job.id]);
  assert.match(log[0].said, /3 markups/);
});

test('savePageMarkups: without a scale lengths and areas save null and totals skip them; a later scale fills them', async () => {
  const t = await tenant('p8@example.com');
  const o = await openTwo(t);
  const p1 = o.pages[0].id;
  const r = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: o.revision, markups: [mk('length', [[0, 0], [72, 0]]), mk('area', [[0, 0], [72, 0], [72, 72]]), mk('count', [[1, 1]])] });
  assert.deepEqual(r.markups.map(m => [m.value_ft, m.value_sqft, m.count_n]), [[null, null, null], [null, null, null], [null, null, 1]]);
  assert.equal(r.totals.plan.length_ft, 0); assert.equal(r.totals.plan.area_sqft, 0); assert.equal(r.totals.plan.count, 1);
  const s = await P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'ratio', ratio_text: '1 in = 20 ft' });
  assert.equal(s.recomputed, 3);
  const l = await P.listPlanMarkups(t.scope, { measure_id: o.measure_id });
  near(l.markups.find(m => m.type === 'length').value_ft, 20, 1e-6);
  near(l.markups.find(m => m.type === 'area').value_sqft, 200, 1e-6);
});

test('savePageMarkups replace semantics: update by id, insert without id, soft-delete the rest, other pages untouched', async () => {
  const t = await tenant('p9@example.com');
  const o = await openTwo(t);
  const [pa, pb] = o.pages.map(p => p.id);
  await P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: pa, method: 'ratio', ratio_text: '1 in = 20 ft' });
  let rev = (await P.planStatus(t.scope, { measure_id: o.measure_id })).revision;
  const first = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pa, revision: rev, markups: [mk('length', [[0, 0], [72, 0]], { subject: 'A' }), mk('length', [[0, 0], [144, 0]], { subject: 'B' })] });
  rev = first.revision;
  const other = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pb, revision: rev, markups: [mk('count', [[5, 5]], { subject: 'Z' })] });
  rev = other.revision;
  assert.equal(other.totals.plan.pages, 2);
  const [a, b] = first.markups;
  const second = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pa, revision: rev, markups: [{ ...mk('length', [[0, 0], [36, 0]], { subject: 'A2' }), id: a.id }, mk('area', [[0, 0], [72, 0], [72, 72]], { subject: 'C' })] });
  assert.equal(second.markups.length, 2);
  assert.equal(second.markups.find(m => m.id === a.id).subject, 'A2'); near(second.markups.find(m => m.id === a.id).value_ft, 10, 1e-6);
  assert.ok(!second.markups.some(m => m.id === b.id));
  const gone = await one('SELECT deleted_at FROM field_plan_markups WHERE id=?', [b.id]);
  assert.ok(gone.deleted_at, 'soft deleted, not removed');
  assert.equal((await P.listPlanMarkups(t.scope, { measure_id: o.measure_id, page_id: pb })).markups.length, 1);
  assert.equal((await P.listPlanMarkups(t.scope, { measure_id: o.measure_id })).markups.length, 3);
  assert.equal(second.totals.plan.pages, 2);
  assert.ok(!second.totals.plan.by_subject.some(s => s.subject === 'B'));
  rev = second.revision;
  await rejects(P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pa, revision: rev, markups: [{ ...mk('length', [[0, 0], [1, 1]]), id: 999999 }] }), 400, /not on this page/);
  const onB = (await P.listPlanMarkups(t.scope, { measure_id: o.measure_id, page_id: pb })).markups[0];
  await rejects(P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pa, revision: rev, markups: [{ ...mk('length', [[0, 0], [1, 1]]), id: onB.id }] }), 400, /not on this page/);
  await rejects(P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pa, revision: rev, markups: [{ ...mk('length', [[0, 0], [1, 1]]), id: a.id }, { ...mk('length', [[0, 0], [1, 1]]), id: a.id }] }), 400, /twice/);
  const empty = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pa, revision: rev, markups: [] });
  assert.equal(empty.markups.length, 0); assert.equal(empty.totals.plan.pages, 1);
});

test('savePageMarkups: a stale revision is a 409 that carries server.revision; a final measure is read-only', async () => {
  const t = await tenant('p10@example.com');
  const o = await openTwo(t);
  const p1 = o.pages[0].id;
  const s1 = await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: o.revision, markups: [mk('count', [[1, 1]])] });
  await assert.rejects(P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: o.revision, markups: [] }), e => {
    assert.equal(e.statusCode, 409); assert.match(e.message, /changed/);
    assert.deepEqual(e.server, { revision: s1.revision }); assert.deepEqual(e.detail, { server: { revision: s1.revision } });
    return true;
  });
  assert.equal((await P.listPlanMarkups(t.scope, { measure_id: o.measure_id })).markups.length, 1, 'the stale save changed nothing');
  await rejects(P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, markups: [] }), 400, /revision/);
  await q("UPDATE field_measures SET status='final' WHERE id=?", [o.measure_id]);
  await rejects(P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: p1, revision: s1.revision, markups: [] }), 409, /final/);
  await rejects(P.setPageScale(t.scope, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: p1, method: 'ratio', ratio_text: '1 in = 10 ft' }), 409, /final/);
});

test('savePageMarkups caps: 2,001 markups and 5,001 vertices are 413; short or non-finite geometry is 400', async () => {
  const t = await tenant('p11@example.com');
  const o = await openTwo(t);
  const base = { measure_id: o.measure_id, page_id: o.pages[0].id, revision: o.revision };
  await rejects(P.savePageMarkups(t.scope, { ...base, markups: Array.from({ length: 2001 }, () => mk('count', [[1, 1]])) }), 413, /2000/);
  await rejects(P.savePageMarkups(t.scope, { ...base, markups: [mk('length', Array.from({ length: 5001 }, (_, i) => [i, 0]))] }), 413, /5000/);
  await P.savePageMarkups(t.scope, { ...base, markups: Array.from({ length: 2000 }, (_, i) => mk('count', [[i, 1]])) }); // exactly at the cap is fine
  const rev = (await P.planStatus(t.scope, { measure_id: o.measure_id })).revision;
  const b2 = { ...base, revision: rev };
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('length', [[0, 0]])] }), 400, /at least 2/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('area', [[0, 0], [1, 1]])] }), 400, /at least 3/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('count', [])] }), 400, /at least 1/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('count', [[Infinity, 1]])] }), 400, /numbers/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('count', [[NaN, 1]])] }), 400, /numbers/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('count', [['1', 1]])] }), 400, /numbers/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('line', [[0, 0], [1, 1]])] }), 400, /type/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: [mk('count', [[1, 1]], { color: 'red' })] }), 400, /colour/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, markups: 'nope' }), 400, /list/);
  await rejects(P.savePageMarkups(t.scope, { ...b2, page_id: 999999, markups: [] }), 404);
});

test('plan drafts: save and read the payload, stale after a save, capped at MAX_DRAFT_BYTES, apart from the roof draft', async () => {
  const t = await tenant('p12@example.com');
  const o = await openTwo(t);
  assert.equal(await P.readPlanDraft(t.scope, { measure_id: o.measure_id }), null);
  const payload = { page_id: o.pages[0].id, markups: [mk('count', [[1, 1]])], zoom: 2 };
  const s = await P.savePlanDraft(t.scope, { measure_id: o.measure_id, base_revision: o.revision, payload });
  assert.equal(s.stale, false); assert.equal(s.base_revision, o.revision);
  const row = await one('SELECT facets, edges, payload, saves FROM field_measure_drafts WHERE measure_id=?', [o.measure_id]);
  assert.equal(JSON.stringify(row.facets), '[]'); assert.equal(JSON.stringify(row.edges), '[]');
  const d = await P.readPlanDraft(t.scope, { measure_id: o.measure_id });
  assert.deepEqual(d.payload, payload); assert.equal(d.stale, false); assert.equal(d.saves, 1);
  await P.savePlanDraft(t.scope, { measure_id: o.measure_id, base_revision: o.revision, payload: { ...payload, zoom: 3 } });
  const d2 = await P.readPlanDraft(t.scope, { measure_id: o.measure_id });
  assert.equal(d2.payload.zoom, 3); assert.equal(d2.saves, 2);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measure_drafts')).n), 1, 'one row per (measure, user)');
  await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: o.pages[0].id, revision: o.revision, markups: [] });
  assert.equal((await P.readPlanDraft(t.scope, { measure_id: o.measure_id })).stale, true);
  await rejects(P.savePlanDraft(t.scope, { measure_id: o.measure_id, base_revision: o.revision, payload: { blob: 'x'.repeat(M.MAX_DRAFT_BYTES + 1) } }), 413);
  await rejects(P.savePlanDraft(t.scope, { measure_id: o.measure_id, base_revision: o.revision, payload: 'nope' }), 400);
  const roof = await M.createMeasure(t.scope, { job_id: t.job.id });
  await rejects(P.savePlanDraft(t.scope, { measure_id: roof.id, payload: {} }), 400, /plan takeoff/);
  assert.equal(await M.readDraft(t.scope, roof.id), null, 'the roof draft reader does not see plan drafts');
});

test('deleteMeasure removes the plan pages, markups and drafts, and unlinks the JPEGs no other page uses', async () => {
  const t = await tenant('p13@example.com');
  const o = await openTwo(t);
  const [pa, pb] = o.pages.map(p => p.id);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8]);
  const r = await files.putBytes(t.scope, jpeg);
  const th = await files.putBytes(t.scope, thumb);
  await q("UPDATE field_plan_pages SET status='ready', raster_key=?, thumb_key=? WHERE id IN (?,?)", [r.storage_key, th.storage_key, pa, pb]);
  await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: pa, revision: o.revision, markups: [mk('count', [[1, 1]])] });
  await P.savePlanDraft(t.scope, { measure_id: o.measure_id, payload: { a: 1 } });
  assert.ok(await files.hasLocal(r.storage_key));
  const gone = await M.deleteMeasure(t.scope, { id: o.measure_id });
  assert.equal(gone.id, o.measure_id);
  for (const tbl of ['field_plan_pages', 'field_plan_markups', 'field_measure_drafts']) assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${tbl}`)).n), 0, tbl);
  assert.equal(await one('SELECT id FROM field_measures WHERE id=?', [o.measure_id]), null);
  assert.equal(await files.hasLocal(r.storage_key), false, 'raster file removed');
  assert.equal(await files.hasLocal(th.storage_key), false, 'thumb file removed');
  assert.ok(await files.hasLocal((await one('SELECT storage_key FROM field_documents WHERE id=?', [o.document_id])).storage_key), 'the source document stays');
});

test('deleteMeasure keeps a JPEG another plan still names; deleteEmptyDrafts never sweeps up a plan measure', async () => {
  const t = await tenant('p14@example.com');
  const o1 = await openTwo(t);
  const o2 = await P.openPlan(t.scope, { job_id: t.job.id, document_id: await upload(t, TWO, 'second.pdf') });
  assert.notEqual(o2.measure_id, o1.measure_id);
  const r = await files.putBytes(t.scope, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]));
  await q("UPDATE field_plan_pages SET status='ready', raster_key=? WHERE measure_id IN (?,?)", [r.storage_key, o1.measure_id, o2.measure_id]);
  const sweep = await M.deleteEmptyDrafts(t.scope, { job_id: t.job.id });
  assert.deepEqual(sweep.deleted, [], 'an untouched plan measure is not an empty roof draft');
  await M.deleteMeasure(t.scope, { id: o1.measure_id });
  assert.ok(await files.hasLocal(r.storage_key), 'still used by the second plan');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_plan_pages WHERE measure_id=?', [o2.measure_id])).n), 2);
  await M.deleteMeasure(t.scope, { id: o2.measure_id });
  assert.equal(await files.hasLocal(r.storage_key), false);
});

test('owner-only document: a non-owner gets 404 from openPlan, planStatus, listPlanMarkups and the other plan reads, even for an existing plan', async () => {
  const t = await tenant('p15@example.com');
  const member = { ...t.scope, role: 'member' };
  const team = await openTwo(t); // control: a team-access document stays readable by the member
  assert.equal((await P.planStatus(member, { measure_id: team.measure_id })).pages.length, 2);
  const up = await documents.uploadDocument(t.scope, { job_id: t.job.id, access: 'owner', file: { upload: true, filename: 'private.pdf', mimetype: 'application/pdf', buffer: TWO } });
  const document_id = up.ids[0];
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id });
  assert.equal(o.created, true);
  await rejects(P.openPlan(member, { job_id: t.job.id, document_id }), 404, /Document not found/);
  await rejects(P.planStatus(member, { measure_id: o.measure_id }), 404, /Document not found/);
  await rejects(P.listPlanMarkups(member, { measure_id: o.measure_id }), 404, /Document not found/);
  await rejects(P.readPlanDraft(member, { measure_id: o.measure_id }), 404, /Document not found/);
  await rejects(P.savePlanDraft(member, { measure_id: o.measure_id, payload: {} }), 404, /Document not found/);
  await rejects(P.savePageMarkups(member, { measure_id: o.measure_id, page_id: 1, revision: 1, markups: [] }), 404, /Document not found/);
  await rejects(P.setPageScale(member, { revision: await curRev(o.measure_id), measure_id: o.measure_id, page_id: 1, method: 'ratio', ratio_text: '1 in = 10 ft' }), 404, /Document not found/);
  await rejects(P.requeueFailedPages(member, { measure_id: o.measure_id }), 404, /Document not found/);
  assert.equal((await P.planStatus(t.scope, { measure_id: o.measure_id })).pages.length, 2, 'the owner still reads it');
});

test('savePageMarkups: a non-integer revision is a 400, not a 409', async () => {
  const t = await tenant('p16@example.com');
  const o = await openTwo(t);
  for (const revision of ['abc', 1.5, NaN]) await rejects(P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: o.pages[0].id, revision, markups: [] }), 400, /Revision must be a number/);
});

test('a sheet range shares one calibrated factor, recomputes every takeoff and rejects incomplete ranges atomically', async () => {
  const t = await tenant('scale-range@example.com');
  const o = await openTwo(t);
  for (const page of o.pages) {
    await P.savePageMarkups(t.scope, { measure_id: o.measure_id, page_id: page.id,
      revision: await curRev(o.measure_id), markups: [mk('length', [[0, 0], [72, 0]])] });
  }
  const revision = await curRev(o.measure_id);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id, revision, method: 'points',
    p1_pt: [0, 0], p2_pt: [72, 0], ref_len: 20, ref_unit: 'ft', page_range: '1-2' };
  for (const page_range of ['1-3', '2-1', '0', '2', '1,2x']) {
    await rejects(P.setPageScale(t.scope, { ...input, page_range }), 400);
    assert.equal(await curRev(o.measure_id), revision);
  }
  const result = await P.setPageScale(t.scope, input);
  assert.deepEqual(result.pages.map(p => p.id), o.pages.map(p => p.id));
  assert.equal(result.recomputed, 2);
  assert.equal(result.revision, revision + 1);
  assert.equal(result.page.id, o.pages[0].id);
  assert.equal(result.pages[1].scale.method, 'ratio');
  assert.equal(result.pages[1].scale.ft_per_pt, 20 / 72);
  const saved = await P.listPlanMarkups(t.scope, { measure_id: o.measure_id });
  assert.deepEqual(saved.markups.map(m => m.value_ft), [20, 20]);
  await rejects(P.setPageScale(t.scope, input), 409);
});

test('polylength and perimeter persist distinct quantities, export their types and rescale only horizontal distances', async () => {
  const t = await tenant('path-mode@example.com');
  const o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const vertices = [[0, 0], [3, 0], [3, 4]];
  const path = (kind, extra) => mk('length', vertices, { appearance: { attrs: { path_kind: kind, ...extra } } });
  const scale = await P.setPageScale(t.scope, { ...input, revision: 1, method: 'ratio', ratio_text: '1 in = 72 ft' });
  for (const invalid of [-1, 'x', false, '']) {
    await rejects(P.savePageMarkups(t.scope, { ...input, revision: scale.revision, markups: [path('polylength', { rise_drop_ft: invalid })] }), 400);
  }
  const saved = await P.savePageMarkups(t.scope, { ...input, revision: scale.revision,
    markups: [path('polylength', { rise_drop_ft: 2 }), path('perimeter')] });
  assert.deepEqual(saved.markups.map(m => [m.value_ft, m.value_sqft]), [[9, null], [12, null]]);
  await P.setPageScale(t.scope, { ...input, revision: saved.revision, method: 'ratio', ratio_text: '1 in = 144 ft' });
  const updated = await P.listPlanMarkups(t.scope, input);
  assert.deepEqual(updated.markups.map(m => m.value_ft), [16, 24]);
  const csv = await M.measureCsv(t.scope, o.measure_id);
  assert.match(csv, /,polylength,16,ft,/);
  assert.match(csv, /,perimeter,24,ft,/);
});

test('cutouts recompute on scale changes and invalid replacement preserves the saved area and revision', async () => {
  const t = await tenant('cutout@example.com');
  const o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const ring = (lo, hi) => [[lo,lo],[hi,lo],[hi,hi],[lo,hi]];
  const area = holes => mk('area', ring(0,10), { appearance: { attrs: { cutouts: holes } } });
  const initial = await P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: [area([ring(1,3)])] });
  const scaled = await P.setPageScale(t.scope, { ...input, revision: initial.revision, method: 'ratio', ratio_text: '1 in = 144 ft' });
  await rejects(P.savePageMarkups(t.scope, { ...input, revision: scaled.revision, markups: [area([ring(8,12)])] }), 400);
  const saved = await P.listPlanMarkups(t.scope, input);
  assert.equal(saved.revision, scaled.revision);
  assert.equal(saved.markups[0].value_sqft, 384);
  assert.match(await M.measureCsv(t.scope, o.measure_id), /,area,384,sqft,/);
});

test('depth uses independent units for volume and wall area across save, recalibration and export', async () => {
  const t = await tenant('depth@example.com');
  const o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const marks = [
    mk('area', [[0,0],[10,0],[10,10],[0,10]], { appearance: { attrs: { depth: { value: 6, unit: 'in' } } } }),
    mk('length', [[0,0],[10,0]], { appearance: { attrs: { length_unit: 'm', depth: { value: 3, unit: 'ft' } } } }),
  ];
  const saved = await P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: marks });
  assert.equal(saved.markups[0].volume_cuft, null);
  const scaled = await P.setPageScale(t.scope, { ...input, revision: saved.revision, method: 'ratio', ratio_text: '1 in = 144 ft' });
  const { markups } = await P.listPlanMarkups(t.scope, input);
  assert.equal(markups[0].volume_cuft, 200);
  assert.equal(markups[1].wall_area_sqft, 60);
  const measure = await M.readMeasure(t.scope, o.measure_id);
  assert.equal(measure.totals.plan.volume_cuft, 200);
  assert.equal(measure.totals.plan.wall_area_sqft, 60);
  const csv = await M.measureCsv(t.scope, o.measure_id);
  assert.match(csv, /depth,depth_unit,volume_cuft,wall_area_sqft/);
  assert.match(csv, /,6,in,200,/);
  assert.match(csv, /,3,ft,,60/);
  marks[0].appearance.attrs.depth.unit = 'bogus';
  await rejects(P.savePageMarkups(t.scope, { ...input, revision: scaled.revision, markups: marks }), 400);
  assert.equal((await P.listPlanMarkups(t.scope, input)).revision, scaled.revision);
});

test('sloped lengths persist, export and rescale while a vertical angle is refused atomically', async () => {
  const t = await tenant('slope@example.com'), o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const line = mk('length', [[0,0],[12,0]], { appearance: { attrs: { slope: { unit: 'pitch', value: 9 } } } });
  const saved = await P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: [line] });
  const scaled = await P.setPageScale(t.scope, { ...input, revision: saved.revision, method: 'ratio', ratio_text: '1 in = 144 ft' });
  assert.match(await M.measureCsv(t.scope, o.measure_id), /,length,30,ft,/);
  line.appearance.attrs.slope = { unit: 'degrees', value: 90 };
  await rejects(P.savePageMarkups(t.scope, { ...input, revision: scaled.revision, markups: [line] }), 400);
  const stored = await P.listPlanMarkups(t.scope, input);
  assert.equal(stored.revision, scaled.revision);
  assert.equal(stored.markups[0].value_ft, 30);
});

test('grouped count symbols keep totals per subject and refuse unknown styles', async () => {
  const t = await tenant('countstyle@example.com'), o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const marker = (style) => mk('count', [[0,0],[18,10]], { subject: 'Valves', appearance: { attrs: { count_style: style } } });
  await rejects(P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: [marker('other')] }), 400);
  const styles = ['check','square','circle','diamond','triangle'];
  const saved = await P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: styles.map(marker) });
  assert.deepEqual(saved.markups.map(m => m.appearance.attrs.count_style), styles);
  assert.equal(saved.totals.plan.by_subject[0].count, 10);
});

test('radial quantities recalibrate and angles export degrees even on an unscaled sheet', async () => {
  const t = await tenant('dimension@example.com'), o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const marker = (kind, pts) => mk('length', pts, { appearance: { attrs: { path_kind: kind } } });
  const marks = [marker('diameter', [[0,0],[20,0]]), marker('radius', [[10,0],[20,0]]),
    marker('sector', [[10,0],[20,0],[10,35]]), marker('angle', [[20,0],[10,0],[10,35]])];
  const saved = await P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: marks });
  assert.equal(saved.markups[3].value_ft, null);
  assert.equal(saved.markups[3].value_degrees, 90);
  const scaled = await P.setPageScale(t.scope, { ...input, revision: saved.revision, method: 'ratio', ratio_text: '1 in = 144 ft' });
  const { markups } = await P.listPlanMarkups(t.scope, input);
  assert.deepEqual(markups.map(m => m.value_ft), [40,20,20,null]);
  const csv = await M.measureCsv(t.scope, o.measure_id);
  assert.match(csv, /,diameter,40,ft,/);
  assert.match(csv, /,radius,20,ft,/);
  assert.match(csv, /,sector,20,ft,/);
  assert.match(csv, /,angle,90.000,deg,/);
  await rejects(P.savePageMarkups(t.scope, { ...input, revision: scaled.revision, markups: [marker('angle', [[0,0],[0,0],[0,10]])] }), 400);
  assert.equal((await P.listPlanMarkups(t.scope, input)).revision, scaled.revision);
});

test('spaces partition page quantities and individual count points without measuring the boundary', async () => {
  const t = await tenant('spaces@example.com'), o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const space = (name, lo, hi) => mk('area', [[lo,lo],[hi,lo],[hi,hi],[lo,hi]], { appearance: { attrs: { space_name: name } } });
  const marks = [space('Building',0,20), space('Room',2,8), mk('length', [[4,4],[7,4]]),
    mk('count', [[3,3],[12,12],[21,21]])];
  const saved = await P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: marks });
  const scaled = await P.setPageScale(t.scope, { ...input, revision: saved.revision, method: 'ratio', ratio_text: '1 in = 72 ft' });
  const totals = (await M.readMeasure(t.scope, o.measure_id)).totals.plan;
  assert.equal(totals.area_sqft, 0);
  assert.equal(totals.length_ft, 3);
  assert.deepEqual(totals.by_space.map(s => [s.name, s.length_ft, s.count]), [['Building',0,1], ['Room',3,1], [null,0,1]]);
  await rejects(P.savePageMarkups(t.scope, { ...input, revision: scaled.revision, markups: [...marks, space('Crossing',10,30)] }), 400);
  assert.equal(await curRev(o.measure_id), scaled.revision);
});

test('layer assignments save and clear, and invalid layer names leave the revision intact', async () => {
  const t = await tenant('layers@example.com'), o = await openTwo(t);
  const input = { measure_id: o.measure_id, page_id: o.pages[0].id };
  const mark = name => mk('count', [[1,2]], { appearance: { attrs: { layer_name: name } } });
  await rejects(P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: [mark({})] }), 400);
  const saved = await P.savePageMarkups(t.scope, { ...input, revision: o.revision, markups: [mark('HVAC')] });
  assert.equal(saved.markups[0].appearance.attrs.layer_name, 'HVAC');
  const cleared = await P.savePageMarkups(t.scope, { ...input, revision: saved.revision, markups: [{ ...mark(undefined), id: saved.markups[0].id }] });
  assert.equal(cleared.markups[0].appearance.attrs.layer_name, undefined);
  assert.equal(cleared.totals.plan.count, 1);
});
