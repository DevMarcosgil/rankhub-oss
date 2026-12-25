// Public Instant Estimator pages: the workspace name must not leak, the embed must not request Google Fonts,
// and Manual mode and the PDF must work from inside the framed embed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-embed-'));
process.env.FILE_STORAGE_DIR = STORE;
process.env.GEOCODE_ENABLED = '0';
delete process.env.GOOGLE_MAPS_API_KEY;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const E = await import('../src/field/estimator.js');
const { EMBED_CSP, DOWNLOAD_CSP, PAGE_CSP, SANDBOX } = await import('../src/field/estimator-embed.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

function pdfStreams(body) {
  const buf = Buffer.from(body);
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const start = buf.indexOf('stream', i);
    if (start < 0) break;
    let data = start + 'stream'.length;
    if (buf[data] === 0x0d) data += 1;
    if (buf[data] === 0x0a) data += 1;
    const end = buf.indexOf('endstream', data);
    if (end < 0) break;
    let sliceEnd = end;
    if (buf[sliceEnd - 1] === 0x0a) sliceEnd -= 1;
    if (buf[sliceEnd - 1] === 0x0d) sliceEnd -= 1;
    try { out.push(zlib.inflateSync(buf.subarray(data, sliceEnd)).toString('latin1')); } catch { /* a stream that is not deflated */ }
    i = end + 'endstream'.length;
  }
  return out.join('\n').replace(/<([0-9A-Fa-f]+)>/g, (_, hex) => Buffer.from(hex, 'hex').toString('latin1'));
}
const anon = () => createBrowser(app);
const key = () => crypto.randomUUID();
const lead = (over = {}) => ({ request_key: key(), name: 'Fixture Homeowner', email: `h${crypto.randomBytes(3).toString('hex')}@homes.example`, phone: '555-0100', address: '1427 Maple Lane, Richmond, KY 40475', material: 'tpo', pitch_band: 'low', stories: '1', ...over });

async function workspace({ name, plan, businessName = '', tradeName = '' }) {
  const email = `${crypto.randomBytes(4).toString('hex')}@est.test`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: name, plan });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Fixture Project', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  if (businessName) await q('INSERT INTO crm_payment_settings (project_id, workspace_id, business_name) VALUES (?,?,?)', [p.insertId, workspaceId, businessName]);
  if (tradeName) await q('INSERT INTO workspace_profile (workspace_id, trade_name) VALUES (?,?)', [workspaceId, tradeName]);
  const link = await E.createEstimator(scope, { name: 'Fixture link' });
  return { scope, link, workspaceId, projectId: p.insertId };
}

test('an internal workspace name is not on any public estimate view, and the public business name is written in full', async () => {
  const hidden = await workspace({ name: 'RankHub Workspace', plan: 'internal' });
  for (const url of [`/estimate/${hidden.link.token}`, `/estimate/${hidden.link.token}/embed`, `/estimate/${hidden.link.token}/manual`]) {
    const page = await anon().get(url);
    assert.equal(page.statusCode, 200, page.body);
    assert.doesNotMatch(page.body, /RankHub Workspace\)/);
    assert.doesNotMatch(page.body, /class="gp-brand"/);
  }
  const shown = await workspace({ name: 'RankHub Workspace', plan: 'internal', businessName: 'Acme Property Services' });
  for (const url of [`/estimate/${shown.link.token}`, `/estimate/${shown.link.token}/embed`, `/estimate/${shown.link.token}/manual`]) {
    const page = await anon().get(url);
    assert.equal(page.statusCode, 200, page.body);
    assert.match(page.body, /class="gp-brand">Acme Property Services</);
    assert.doesNotMatch(page.body, /RankHub Workspace\)/);
    assert.doesNotMatch(page.body, />CPS</);
  }
  const trade = await workspace({ name: 'RankHub Workspace', plan: 'internal', tradeName: 'Acme Property Services' });
  const tradePage = await anon().get(`/estimate/${trade.link.token}/embed`);
  assert.match(tradePage.body, /Acme Property Services/);
  assert.doesNotMatch(tradePage.body, /RankHub Workspace\)/);
  const ordinary = await workspace({ name: 'Fixture Roofing', plan: 'free' });
  const ordinaryPage = await anon().get(`/estimate/${ordinary.link.token}/embed`);
  assert.match(ordinaryPage.body, /class="gp-brand">Fixture Roofing</);
});

test('the embed does not request Google Fonts, and its CSP is otherwise unchanged', async () => {
  const t = await workspace({ name: 'Fixture Roofing', plan: 'free' });
  const emb = await anon().get(`/estimate/${t.link.token}/embed`);
  assert.equal(emb.headers['content-security-policy'], EMBED_CSP);
  assert.doesNotMatch(emb.body, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.doesNotMatch(emb.body, /<script/i);
  const full = await anon().get(`/estimate/${t.link.token}`);
  assert.match(full.body, /fonts\.googleapis\.com/);
  assert.equal(full.headers['content-security-policy'], PAGE_CSP);
});

test('the parity tracer save route is public: an anonymous trace post answers JSON, not the sign-in page', async () => {
  const t = await workspace({ name: 'RankHub Workspace', plan: 'internal', businessName: 'Acme Property Services' });
  const body = lead();
  const posted = await anon().post(`/estimate/${t.link.token}/embed`, new URLSearchParams(body).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(posted.statusCode, 200, posted.body);
  const traced = await anon().post(`/estimate/${t.link.token}/trace`, JSON.stringify({ request_key: body.request_key, p1: [0, 320], p2: [640, 320], ref_len: '413.47', ref_unit: 'ft', rotation: 0, facets: [{ id: 'a', ring_px: [[270, 270], [370, 270], [370, 370], [270, 370]], pitch: 6 }], edges: [] }), { 'content-type': 'application/json' });
  // The fixture property has no pin on file, so the save itself is refused — as JSON, by the estimator.
  assert.match(traced.headers['content-type'], /application\/json/);
  assert.ok(traced.statusCode === 400 || traced.statusCode === 409, `expected a JSON refusal, got ${traced.statusCode}: ${traced.body.slice(0, 120)}`);
  assert.doesNotMatch(traced.body, /Sign in/);
});

test('the map editor routes are public: an anonymous map post and tile request answer for themselves, not the sign-in page', async () => {
  const t = await workspace({ name: 'RankHub Workspace', plan: 'internal', businessName: 'Acme Property Services' });
  const body = lead();
  const posted = await anon().post(`/estimate/${t.link.token}/embed`, new URLSearchParams(body).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(posted.statusCode, 200, posted.body);
  const saved = await anon().post(`/estimate/${t.link.token}/map`, JSON.stringify({ request_key: body.request_key, action: 'save', facets: [], edges: [] }), { 'content-type': 'application/json' });
  // The fixture property has no pin on file, so the save itself is refused — as JSON, by the estimator.
  assert.match(saved.headers['content-type'], /application\/json/);
  assert.ok(saved.statusCode === 400 || saved.statusCode === 409, `expected a JSON refusal, got ${saved.statusCode}: ${saved.body.slice(0, 120)}`);
  assert.doesNotMatch(saved.body, /Sign in/);
  // With no pin there is nothing to bound tiles to: a 404 from the estimator, not a login wall.
  // The canonical tile path is extensionless — behind the production proxy the .jpg path loses
  // its query string (the aerial v3 lesson), so the map's template carries no extension.
  const tile = await anon().get(`/estimate/${t.link.token}/tiles/20/262144/262144?request_key=${encodeURIComponent(body.request_key)}`);
  assert.equal(tile.statusCode, 404);
  assert.doesNotMatch(tile.body, /Sign in/);
});

test('from the embed, manual mode stays on an embed route and the PDF downloads without frame-ancestors self', async () => {
  const t = await workspace({ name: 'RankHub Workspace', plan: 'internal', businessName: 'Acme Property Services' });
  const body = lead();
  const posted = await anon().post(`/estimate/${t.link.token}/embed`, new URLSearchParams(body).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(posted.statusCode, 200, posted.body);
  assert.equal(posted.headers['content-security-policy'], EMBED_CSP);
  const manualHref = `/estimate/${t.link.token}/embed/manual?request_key=${encodeURIComponent(body.request_key)}`;
  const pdfHref = `/estimate/${t.link.token}/embed/pdf?request_key=${encodeURIComponent(body.request_key)}`;
  assert.match(posted.body, new RegExp(`href="${manualHref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
  assert.match(posted.body, new RegExp(`href="${pdfHref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" download="roof-estimate\\.pdf"`));
  // The one sanctioned way out of the frame is the tracer: it needs scripts (the embed runs none), so
  // its link opens the full page in a NEW tab, like the terms and financing links — never in-frame.
  const fullManualLinks = posted.body.match(new RegExp(`<a[^>]*href="/estimate/${t.link.token}/manual[^>]*>`, 'g')) || [];
  assert.ok(fullManualLinks.length >= 1, 'the tracer popup link is present');
  for (const tag of fullManualLinks) assert.match(tag, /target="_blank"/, `full-page link must open in a new tab: ${tag}`);
  assert.doesNotMatch(posted.body, new RegExp(`href="/estimate/${t.link.token}/pdf`));
  assert.doesNotMatch(posted.body, /target="_top"|window\.top/);
  assert.doesNotMatch(posted.body, /RankHub Workspace\)/);
  assert.match(posted.body, /Acme Property Services/);

  const manual = await anon().get(manualHref);
  assert.equal(manual.statusCode, 200, manual.body);
  assert.equal(manual.headers['content-security-policy'], EMBED_CSP);
  assert.match(manual.body, /Adjust your roof/);
  assert.doesNotMatch(manual.body, /fonts\.googleapis\.com|RankHub Workspace\)/);
  assert.match(manual.body, /Acme Property Services/);
  const manualPost = await anon().post(`/estimate/${t.link.token}/embed/manual`, new URLSearchParams({ request_key: body.request_key }).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.notEqual(manualPost.statusCode, 401);
  assert.notEqual(manualPost.statusCode, 403);
  assert.equal(manualPost.headers['content-security-policy'], EMBED_CSP);

  const pdf = await anon().get(pdfHref);
  assert.equal(pdf.statusCode, 200, pdf.body);
  assert.match(pdf.headers['content-type'], /application\/pdf/);
  assert.match(pdf.headers['content-disposition'], /attachment;\s*filename="roof-estimate\.pdf"/);
  assert.equal(pdf.headers['content-security-policy'], DOWNLOAD_CSP);
  assert.doesNotMatch(String(pdf.headers['content-security-policy']), /frame-ancestors/);
  assert.match(pdf.body, /^%PDF/);
  const streams = pdfStreams(pdf.rawPayload || pdf.body);
  assert.match(streams, /Acme Property Services/);
  assert.doesNotMatch(streams, /RankHub Workspace\)/);

  const topManual = await anon().get(`/estimate/${t.link.token}/manual?request_key=${body.request_key}`);
  assert.equal(topManual.headers['content-security-policy'], PAGE_CSP);
  const topPdf = await anon().get(`/estimate/${t.link.token}/pdf?request_key=${body.request_key}`);
  assert.equal(topPdf.statusCode, 200, topPdf.body);
  assert.equal(topPdf.headers['content-security-policy'], PAGE_CSP);

  const loader = await anon().get('/widgets/estimate.js');
  assert.match(loader.body, new RegExp(SANDBOX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(loader.body, /allow-top-navigation/);
});
