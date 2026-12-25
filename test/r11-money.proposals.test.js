// r11 money track (2026-10-05): BUG-019 (contract value after SIGNED change orders on /field/proposal and the public
// /p page), BUG-026 (workspace logo and brand colour on /p and on the proposal PDF) and BUG-051 (a bad signature stroke
// payload answers with a readable reason on the sign page, not a bare 400). Fixture as test/field.order.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r11-money-prop-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const settings = await import('../src/field/settings.js');
const pdf = await import('../src/field/pdf.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
async function sent(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const s = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  return { id: made.id, token: s.public_path.slice(3), hash: s.pdf_sha256 };
}
async function signed(a, f, option = 'good') {
  const s = await sent(a, f);
  const v = createBrowser(app);
  const r = await v.post(`/p/${s.token}/sign?format=json`, { ...SIGNER, option, signature_png: PNG_1PX, hash: s.hash });
  assert.equal(r.statusCode, 200, r.body);
  return s;
}
async function changeOrder(a, proposalId, unitPrice, { sign = true } = {}) {
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: proposalId, description: 'Extra flashing', lines: [{ description: 'Step flashing', qty: 1, unit_price: unitPrice }] });
  const shared = await proposals.sendChangeOrder(a.scope, { id: co.id });
  if (sign) {
    const v = createBrowser(app);
    const r = await v.post(`${shared.public_path}/sign?format=json`, { ...SIGNER, signature_png: PNG_1PX, hash: shared.pdf_sha256 });
    assert.equal(r.statusCode, 200, r.body);
  }
  return co;
}

test('BUG-019: the contract value after change orders counts only SIGNED change orders, on /field/proposal and /p', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const s = await signed(a, f);
  const before = await a.read('proposal', `&id=${s.id}`);
  const total = before.extra.p.options.find(o => o.key === 'good').total_cents;
  assert.deepEqual(before.extra.p.contract, { original_cents: total, change_orders_cents: 0, signed_change_orders: 0, after_change_orders_cents: total });

  await changeOrder(a, s.id, '260');
  await changeOrder(a, s.id, '-40');
  await changeOrder(a, s.id, '999', { sign: false }); // shared, not signed: does not count
  const after = await a.read('proposal', `&id=${s.id}`);
  assert.equal(after.extra.p.contract.signed_change_orders, 2);
  assert.equal(after.extra.p.contract.change_orders_cents, 22000);
  assert.equal(after.extra.p.contract.after_change_orders_cents, total + 22000);
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${s.id}`);
  assert.match(page.body, /Contract value after change orders/);

  const pub = await createBrowser(app).get(`/p/${s.token}?format=json`);
  assert.equal(pub.json().contract.after_change_orders_cents, total + 22000);
  const html = await createBrowser(app).get(`/p/${s.token}`);
  assert.match(html.body, /Contract value after change orders/);
  const money = c => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  assert.ok(html.body.includes(money(total + 22000)), 'the public page shows the new contract value');

  const job = await proposals.contractValueForJob(a.scope, f.job.id);
  assert.equal(job.after_change_orders_cents, total + 22000, 'the job rule (picked price + signed change orders) gives the same number');
  const price = await one('SELECT price_cents FROM field_jobs WHERE id=?', [f.job.id]);
  assert.equal(Number(price.price_cents), total, 'the job price itself is unchanged by design');
});

// A tiny valid 1x1 PNG logo (the same bytes as the signature fixture).
const LOGO = PNG_1PX;
test('BUG-026: the workspace logo and brand colour show on the public proposal page and in the proposal PDF', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  await settings.saveBranding(a.workspaceId, { brand_color: '#aa3300', logo_data: LOGO });
  const s = await sent(a, f);
  const html = await createBrowser(app).get(`/p/${s.token}`);
  assert.equal(html.statusCode, 200);
  assert.ok(html.body.includes(`src="${LOGO}"`), 'the logo is on /p');
  assert.match(html.body, /--accent:#aa3300/, 'the brand colour token is on /p');

  const row = await one('SELECT pdf_path FROM field_proposals WHERE id=?', [s.id]);
  const bytes = await proposals.readStored(row.pdf_path);
  assert.ok(bytes && bytes.length > 0);
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/, 'the PDF embeds the logo image');
  // The colour helper: #aa3300 -> rgb(0.667, 0.2, 0); a missing or bad value -> no colour (old look).
  const brand = pdf.brandOf({ color: '#aa3300', logo: LOGO });
  assert.ok(brand.logo && brand.logo.mime === 'png');
  assert.ok(Math.abs(brand.color.red - 0xaa / 255) < 1e-9 && brand.color.blue === 0);
  assert.deepEqual(pdf.brandOf({ color: 'red', logo: 'https://example.com/x.png' }), { logo: null, color: null });
});

test('BUG-026: without branding the proposal PDF carries no image', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const s = await sent(a, f);
  const row = await one('SELECT pdf_path FROM field_proposals WHERE id=?', [s.id]);
  const bytes = await proposals.readStored(row.pdf_path);
  assert.doesNotMatch(Buffer.from(bytes).toString('latin1'), /\/Subtype\s*\/Image/);
});

test('BUG-051: a bad signature stroke payload shows a readable reason on the sign page and over JSON', async () => {
  const a = await tenant(); const f = await seedRoofr(a);
  const s = await sent(a, f);
  const v = createBrowser(app);
  for (const strokes of ['{"x":1}', '[{"x":1,"y":2}]', 'not json', '[{"points":[{"x":"a","y":1}]}]']) {
    const body = new URLSearchParams({ ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: s.hash, signature_strokes: strokes }).toString();
    const form = await v.post(`/p/${s.token}/sign`, body, { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' });
    assert.equal(form.statusCode, 400, strokes);
    assert.match(form.body, /class="error"[^>]*>[^<]*(signature|drawn)[^<]*</i, `the page states the reason for ${strokes}`);
    assert.match(form.body, /draw your signature again/i, `the page says what to do for ${strokes}`);
    const json = await v.post(`/p/${s.token}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: s.hash, signature_strokes: strokes });
    assert.equal(json.statusCode, 400);
    assert.match(json.json().error, /draw your signature again/i);
  }
  const p = await one('SELECT status FROM field_proposals WHERE id=?', [s.id]);
  assert.equal(p.status, 'sent', 'nothing was signed');
});
