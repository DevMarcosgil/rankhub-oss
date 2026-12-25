// Notice, print suppression, the measure hand-off and the CRR/realty split (migration 497).
// Real app, real test database. Prices and sentences here are fixtures. Nothing in src/ is seeded.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-notice-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.ESTIMATOR_AUTO_MEASURE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const E = await import('../src/field/estimator.js');
const { EMBED_CSP } = await import('../src/field/estimator-embed.js');
const { fail } = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); delete process.env.ESTIMATOR_AUTO_MEASURE; });
beforeEach(resetTables);

const ADDRESS = '1427 Maple Lane, Richmond, KY 40475';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Fixture Roofing ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `crr-${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId, workspaceId, userId };
}
const anon = () => createBrowser(app);
const key = () => crypto.randomUUID();
const lead = (over = {}) => ({ request_key: key(), name: 'Fixture Homeowner', email: `h${crypto.randomBytes(3).toString('hex')}@homes.example`, phone: '555-0100', address: ADDRESS, material: 'tpo', pitch_band: 'low', stories: '1', ...over });
const TOTALS = (area, pitch = 3) => ({ area_sqft: area, by_pitch: [{ pitch, area_sqft: area }] });
async function drawnJob(t, { address = ADDRESS, area = 2000, pitch = 3, accuracy = 'unverified', source = 'draw', status = 'final', lat = 37.8, lng = -84.3 } = {}) {
  const job = await field.createJobTx(t.scope, { customer_name: 'Fixture Owner', address });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [lat, lng, job.id]);
  const m = await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.pid, job.id, source, status, '[]', '[]', JSON.stringify(TOTALS(area, pitch)), accuracy]);
  return { job, measureId: m.insertId };
}
async function passGate(t) {
  for (let i = 0; i < 4; i += 1) await drawnJob(t, { address: `${100 + i} Gate Road, Richmond, KY 40475`, accuracy: 'verified', lat: 38 + i / 100, lng: -85 });
}
const KY = async () => ({ lat: 37.7479, lng: -84.2947, precision: 'rooftop' });
const OUTSIDE = async () => ({ lat: 37, lng: -120, precision: 'rooftop' });
async function arm(t, l, over = {}) {
  await E.saveFlow(t.scope, { id: l.id, auto_measure: '1', auto_daily_cap: '5', pending_text: 'FIXTURE PENDING we will look at the roof.', ...over });
  return E.estimatorByToken(l.token);
}

test('notice is escaped, an empty notice shows nothing, print CSS appears only when the switch is on, and the embed policy is unchanged', async () => {
  const t = await tenant('notice@est.test');
  const l = await E.createEstimator(t.scope, { name: 'Fixture link' });
  const nasty = 'FIXTURE <script>alert(1)</script> & "q"';
  await E.saveFlow(t.scope, { id: l.id, notice_text: '', no_print: '0', print_text: nasty });
  const quiet = await anon().get(`/estimate/${l.token}`);
  assert.equal(quiet.statusCode, 200);
  assert.doesNotMatch(quiet.body, /class="est-notice"/);
  assert.doesNotMatch(quiet.body, /@media print/);
  await E.saveFlow(t.scope, { id: l.id, notice_text: nasty, no_print: '1', print_text: nasty });
  for (const url of [`/estimate/${l.token}`, `/estimate/${l.token}/embed`]) {
    const page = await anon().get(url);
    assert.equal(page.statusCode, 200, page.body);
    assert.match(page.body, /class="est-notice"/);
    assert.match(page.body, /one-year craftsmanship warranty/);
    assert.match(page.body, /GAF, the manufacturer/);
    assert.match(page.body, /System Plus Limited Warranty on a Lifetime Roofing System/);
    assert.doesNotMatch(page.body, /50-year lifetime/i);
    assert.match(page.body, /FIXTURE &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(page.body, /<script>alert/);
    assert.match(page.body, /@media print/);
    assert.match(page.body, /font-size:1\.5rem/);
  }
  const emb = await anon().get(`/estimate/${l.token}/embed`);
  assert.equal(emb.headers['content-security-policy'], EMBED_CSP);
  assert.doesNotMatch(EMBED_CSP, /script-src|unsafe-eval/);
  assert.doesNotMatch(emb.body, /<script/i);
  await assert.rejects(E.saveFlow(t.scope, { id: l.id, notice_text: 'x'.repeat(1501) }), { statusCode: 400 });
});

test('auto measure: flag off is not called; on with no area and a Kentucky pin is called once and stays unverified; replay does not call again', async () => {
  const t = await tenant('auto@est.test');
  const l = await E.createEstimator(t.scope, { name: 'Fixture link' });
  await passGate(t);
  await E.savePrices(t.scope, { low_tpo_low: '111', high_tpo_low: '222' });
  let calls = 0;
  const real = E.estimatorDeps.requestAuto;
  E.estimatorDeps.requestAuto = async (scope, input) => { calls += 1; return real(scope, input); };
  try {
    delete process.env.ESTIMATOR_AUTO_MEASURE;
    const off = await arm(t, l);
    await E.submitEstimate(off, lead(), { geocoder: KY });
    assert.equal(calls, 0, 'flag off');
    process.env.ESTIMATOR_AUTO_MEASURE = '1';
    const on = await arm(t, l);
    const body = lead();
    const first = await E.submitEstimate(on, body, { geocoder: KY });
    assert.equal(first.price, null);
    assert.equal(first.locked_reason, 'no_area');
    assert.equal(calls, 1);
    const sub = await one('SELECT job_id, auto_requested, locked_reason FROM field_estimator_submissions WHERE request_key=?', [body.request_key]);
    const measure = await one('SELECT source, accuracy, status FROM field_measures WHERE job_id=? AND source=?', [sub.job_id, 'auto']);
    assert.equal(measure.source, 'auto');
    assert.equal(measure.accuracy, 'unverified');
    assert.equal(measure.status, 'draft');
    const task = await one('SELECT title FROM crm_tasks WHERE project_id=? AND title=?', [t.pid, 'Check auto measure, then send proposal']);
    assert.equal(task.title, 'Check auto measure, then send proposal');
    await E.submitEstimate(on, body, { geocoder: KY });
    assert.equal(calls, 1, 'replay does not queue a second measure');
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_measures WHERE source=?', ['auto'])).n), 1);
    const html = await anon().post(`/estimate/${l.token}`, new URLSearchParams(lead()).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
    assert.match(html.body, /FIXTURE PENDING we will look at the roof\./);
    assert.doesNotMatch(html.body, /We will contact you with your estimate/);
  } finally {
    E.estimatorDeps.requestAuto = real;
    delete process.env.ESTIMATOR_AUTO_MEASURE;
  }
});

test('auto measure: no tile still saves the lead and writes one log line; a priced lead is not measured; a 409 is swallowed', async () => {
  const t = await tenant('tile@est.test');
  const l = await E.createEstimator(t.scope, { name: 'Fixture link' });
  await passGate(t);
  await E.savePrices(t.scope, { low_tpo_low: '111', high_tpo_low: '222' });
  process.env.ESTIMATOR_AUTO_MEASURE = '1';
  let calls = 0;
  const real = E.estimatorDeps.requestAuto;
  E.estimatorDeps.requestAuto = async (scope, input) => { calls += 1; return real(scope, input); };
  try {
    const on = await arm(t, l);
    const missed = await E.submitEstimate(on, lead({ address: '9 Outside Road, Nowhere, ZZ 00000' }), { geocoder: OUTSIDE });
    assert.equal(missed.price, null);
    assert.equal(calls, 0);
    const job = await one('SELECT id FROM field_jobs WHERE project_id=? AND address LIKE ?', [t.pid, '9 Outside%']);
    assert.ok(job, 'the lead still has a job');
    const logs = await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Auto measure%'", [job.id]);
    assert.equal(logs.length, 1);
    assert.match(logs[0].said, /no range-readable LiDAR tile/);
    await drawnJob(t, { address: ADDRESS, area: 2000, lat: 37.7479, lng: -84.2947 });
    const priced = await E.submitEstimate(on, lead(), { geocoder: KY });
    assert.ok(priced.price, 'a drawn roof with a typed price still shows the range');
    assert.equal(calls, 0, 'a priced lead does not queue a measure');
    E.estimatorDeps.requestAuto = async () => { calls += 1; fail(409, 'This job is archived.'); };
    const offset = async () => ({ lat: 37.7492, lng: -84.2947, precision: 'rooftop' });
    const refused = await E.submitEstimate(on, lead({ address: '8 Another Street, Richmond, KY 40475' }), { geocoder: offset });
    assert.equal(refused.received, true);
    assert.equal(refused.price, null);
    assert.equal(calls, 1);
    const refusedJob = await one('SELECT id FROM field_jobs WHERE project_id=? AND address LIKE ?', [t.pid, '8 Another%']);
    assert.ok(refusedJob);
    const refusedLogs = await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Auto measure%'", [refusedJob.id]);
    assert.equal(refusedLogs.length, 1);
    assert.match(refusedLogs[0].said, /refused/);
  } finally {
    E.estimatorDeps.requestAuto = real;
    delete process.env.ESTIMATOR_AUTO_MEASURE;
  }
});

test('a blank daily cap stays off, and a cap of 1 does not queue a second measure the same day', async () => {
  const t = await tenant('cap@est.test');
  const l = await E.createEstimator(t.scope, { name: 'Fixture link' });
  await passGate(t);
  await E.savePrices(t.scope, { low_tpo_low: '111', high_tpo_low: '222' });
  process.env.ESTIMATOR_AUTO_MEASURE = '1';
  let calls = 0;
  const real = E.estimatorDeps.requestAuto;
  E.estimatorDeps.requestAuto = async (scope, input) => { calls += 1; return real(scope, input); };
  try {
    const blank = await arm(t, l, { auto_daily_cap: '' });
    await E.submitEstimate(blank, lead(), { geocoder: KY });
    assert.equal(calls, 0, 'empty cap is off');
    const capped = await arm(t, l, { auto_daily_cap: '1' });
    await E.submitEstimate(capped, lead(), { geocoder: KY });
    await E.submitEstimate(capped, lead({ address: '2 Second Street, Richmond, KY 40475' }), { geocoder: KY });
    assert.equal(calls, 1);
    assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_estimator_submissions WHERE estimator_id=? AND auto_requested=1", [l.id])).n), 1);
  } finally {
    E.estimatorDeps.requestAuto = real;
    delete process.env.ESTIMATOR_AUTO_MEASURE;
  }
});

test('a Acme Roofing lead never writes into the realty project or a Keller Williams pipeline', async () => {
  const t = await tenant('route@est.test');
  const realty = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Keller Williams Acme Property Group', 'realty-route.example']);
  const l = await E.createEstimator(t.scope, { name: 'CRR link' });
  const body = lead();
  const page = await anon().post(`/estimate/${l.token}`, body);
  assert.equal(page.statusCode, 200, page.body);
  const tables = ['crm_contacts', 'crm_opportunities', 'crm_tasks', 'crm_pipelines', 'crm_lead_sources', 'field_jobs', 'field_estimator_submissions', 'field_estimators'];
  for (const table of tables) {
    const n = Number((await one(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE project_id=?`, [realty.insertId])).n);
    assert.equal(n, 0, `${table} on the realty project`);
  }
  const notes = Number((await one('SELECT COUNT(*) AS n FROM crm_notes n JOIN crm_contacts c ON c.id=n.contact_id WHERE c.project_id=?', [realty.insertId])).n);
  assert.equal(notes, 0, 'notes on the realty project');
  const crrContact = Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=? AND email=?', [t.pid, body.email])).n);
  assert.equal(crrContact, 1);
  const pipe = await one('SELECT p.project_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE o.project_id=?', [t.pid]);
  assert.equal(Number(pipe.project_id), Number(t.pid));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE project_id=? AND name LIKE ?', [realty.insertId, '%Keller%'])).n), 0);
});

test('a lead can download the PDF, and the result keeps the two warranties apart with no extra charge line', async () => {
  const t = await tenant('pdf@est.test');
  const l = await E.createEstimator(t.scope, { name: 'Fixture link' });
  const missing = await anon().get(`/estimate/${l.token}/pdf?request_key=${crypto.randomUUID()}`);
  assert.equal(missing.statusCode, 404);
  const body = lead();
  const html = await anon().post(`/estimate/${l.token}`, new URLSearchParams(body).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /one-year craftsmanship warranty/);
  assert.match(html.body, /GAF, the manufacturer/);
  assert.match(html.body, /System Plus Limited Warranty on a Lifetime Roofing System/);
  assert.match(html.body, /Doesn't look right\? Switch to manual/);
  assert.doesNotMatch(html.body, /tear-off|decking|permit|upcharge|50-year lifetime/i);
  const pdf = await anon().get(`/estimate/${l.token}/pdf?request_key=${body.request_key}`);
  assert.equal(pdf.statusCode, 200, pdf.body);
  assert.match(pdf.body, /^%PDF/);
});

test('migration 497 applies twice on a scratch database', async () => {
  const url = new URL(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);
  const admin = await mysql.createConnection({ host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), multipleStatements: true });
  const name = 'rankhub_scratch_495';
  const apply = async (file) => {
    const sql = fs.readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
    const stmts = sql.split(/;\s*(?:\r?\n|$)/).map((s) => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
    for (const stmt of stmts) {
      try { await admin.query(stmt); }
      catch (e) { if (e.code !== 'ER_DUP_FIELDNAME' && e.code !== 'ER_DUP_KEYNAME') throw e; }
    }
  };
  try {
    await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await admin.query(`CREATE DATABASE \`${name}\``);
    await admin.query(`USE \`${name}\``);
    await apply('258_roofr_instant_estimator.sql');
    await apply('497_estimator_notice.sql');
    await apply('497_estimator_notice.sql');
    const cols = await admin.query("SELECT COLUMN_NAME AS c FROM information_schema.columns WHERE table_schema=? AND table_name='field_estimators' AND COLUMN_NAME IN ('notice_text','no_print','print_text','auto_measure','pending_text','auto_daily_cap')", [name]);
    assert.equal(cols[0].length, 6);
    const sub = await admin.query("SELECT COLUMN_DEFAULT AS d, IS_NULLABLE AS n FROM information_schema.columns WHERE table_schema=? AND table_name='field_estimator_submissions' AND COLUMN_NAME='auto_requested'", [name]);
    assert.equal(String(sub[0][0].d), '0');
    assert.equal(sub[0][0].n, 'NO');
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await admin.end();
  }
});
