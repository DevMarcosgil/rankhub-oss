// test/r13-sales.mobile.test.js — r13 track 5 (2026-10-06): the pages this track changed render at 390 px with no sideways
// page scroll, in headless Chrome (skipped when Chrome is not installed): material order (templates panel), catalog (tax
// rates, default suppliers, CSV mapping), measure (per-structure table, image tracer), proposal (File Manager attach,
// view count) and the customer /p page. Synthetic data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-mobile-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const orders = await import('../src/field/order.js');
const catalog = await import('../src/field/catalog.js');
const measure = await import('../src/field/measure.js');
const documents = await import('../src/field/documents.js');
const { offsetLngLat } = await import('../src/field/geometry.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const hasChrome = fs.existsSync(DEFAULT_CHROME);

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
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, session: session(userId, workspaceId), scope: { workspaceId, projectId, userId, role: 'owner' }, b, must };
}
const O = [-84.2947, 37.7479];
const rect = (e0, n0, w, h) => [[0, 0], [w, 0], [w, h], [0, h]].map(([e, n]) => offsetLngLat(O, e0 + e, n0 + n)).map(p => [Math.round(p[0] * 1e9) / 1e9, Math.round(p[1] * 1e9) / 1e9]);

test('r13 sales pages at 390 px: no sideways page scroll on order, catalog, measure (structures and image), proposal and /p', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const a = await tenant('r13-phone@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const tr = await catalog.saveTaxRate(a.scope, { name: 'Kentucky state sales and use tax on materials', pct: '6' });
  await catalog.setItemTaxRates(a.scope, { item_id: f.catalog['Architectural shingles'], tax_rate_ids: [tr.id] });
  await catalog.setSupplierDefault(a.scope, { category: 'Ventilation and attic exhaust products', supplier: 'A supplier with a fairly long trading name LLC' });
  const signedP = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: signedP.id, revision: 1 });
  const r = await createBrowser(app).post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'better', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  await orders.saveOrderTemplate(a.scope, { proposal_id: signedP.id, name: 'Asphalt reroof with ice and water along every eave', waste_pct: '12' });
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  const d = await PDFDocument.create(); d.addPage([200, 200]);
  await documents.uploadDocument(a.scope, { job_id: f.job.id, file: { upload: true, filename: 'Manufacturer-warranty-booklet-architectural-shingles-2026-edition.pdf', mimetype: 'application/pdf', buffer: Buffer.from(await d.save()) } });
  const m = await measure.createMeasure(a.scope, { job_id: f.job.id });
  await measure.saveMeasure(a.scope, { id: m.id, revision: 1, facets: [{ id: 'h1', ring: rect(0, 0, 40, 15), pitch: 6, structure: 'House' }, { id: 'g1', ring: rect(120, 0, 20, 20), pitch: 4, structure: 'Detached garage' }], edges: [] });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.from([0, 0, 3, 0x20, 0, 0, 2, 0x58, 8, 2, 0, 0, 0]), Buffer.alloc(4)]);
  const im = await measure.createImageMeasure(a.scope, { job_id: f.job.id, image: { buffer: png, filename: 'plan.png' } });

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: a.session, rh_project: a.projectId });
    const pid = a.projectId;
    const urls = [
      `/field/order?project=${pid}&proposal=${signedP.id}`,
      `/field/catalog?project=${pid}`,
      `/field/catalog?project=${pid}&item=${f.catalog['Architectural shingles']}`,
      `/field/measure?project=${pid}&job=${f.job.id}&measure=${m.id}`,
      `/field/measure?project=${pid}&job=${f.job.id}&measure=${im.id}`,
      `/field/proposal?project=${pid}&id=${draft.id}`,
      `/field/proposal?project=${pid}&id=${signedP.id}`,
      `/field/proposals?project=${pid}&job=${f.job.id}`,
      sent.public_path,
    ];
    for (const url of urls) {
      const res = await phone.open(base + url);
      assert.equal(res.overflow, false, `${url}: page scrolls sideways (${res.sw}px) ${JSON.stringify(res.offenders)}`);
    }
  } finally { await phone.close(); }
});
