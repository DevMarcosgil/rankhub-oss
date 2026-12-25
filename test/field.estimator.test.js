// test/field.estimator.test.js — the Instant Estimator (migration 258): hashed tokens, lead capture with its source, each of the
// three gates locking the price, price math in cents from the database, the owner settings and permission checks.
// Real app, real test database. Every price here is typed by the test into the owner's own table; none exists by default.
// MUST-FAIL fixtures: a 3-measure gate, no typed price, no drawn roof, a typed (manual) or draft measure, another material's
// price, a pin 100 m away, an approximate geocode, a replaced / turned-off / malformed token, tenant B's prices for tenant A's
// link, a Crew role changing prices.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-estimator-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const E = await import('../src/field/estimator.js');
const { hashToken } = await import('../src/util/token-hash.js');
const { SANDBOX } = await import('../src/field/estimator-embed.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const ADDRESS = '1427 Maple Lane, Richmond, KY 40475';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `Acme Roofing ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId, workspaceId, userId };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
}
const anon = () => createBrowser(app);
const key = () => crypto.randomUUID();
const lead = (over = {}) => ({ request_key: key(), name: 'Hannah Homeowner', email: `h${crypto.randomBytes(3).toString('hex')}@homes.example`, phone: '555-0100', address: ADDRESS, material: 'tpo', pitch_band: 'low', stories: '1', ...over });
const post = (token, payload) => anon().post(`/estimate/${token}`, payload);
const TOTALS = (area, pitch = 3) => ({ area_sqft: area, by_pitch: [{ pitch, area_sqft: area }] });

// A drawn job with a measure. accuracy defaults to unverified; the gate counts only 'verified'.
async function drawnJob(t, { address = ADDRESS, area = 2000, pitch = 3, accuracy = 'unverified', source = 'draw', status = 'final', lat = 37.7479, lng = -84.2947 } = {}) {
  const job = await field.createJobTx(t.scope, { customer_name: 'Rita Roof', address });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [lat, lng, job.id]);
  const m = await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.pid, job.id, source, status, '[]', '[]', JSON.stringify(TOTALS(area, pitch)), accuracy]);
  return { job, measureId: m.insertId };
}
// Four verified measures (the gate) on other roofs, so the address under test keeps its own measure.
async function passGate(t, n = 4) {
  for (let i = 0; i < n; i += 1) await drawnJob(t, { address: `${100 + i} Gate Road, Richmond, KY 40475`, accuracy: 'verified', lat: 37.8 + i / 1000, lng: -84.3 });
}
// The owner's own typed prices, through the same function the settings page uses.
const typePrices = (t, fields = { low_tpo_low: '450', high_tpo_low: '550' }) => E.savePrices(t.scope, fields);
async function link(t, over = {}) { const l = await E.createEstimator(t.scope, { name: 'Website estimate', ...over }); return { ...l, token: l.token }; }

test('a link stores only the SHA-256 of its token; the page opens with it and not with a malformed, replaced or disabled one', async () => {
  const t = await tenant('hash@est.test'); const l = await link(t);
  assert.match(l.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(l.path, `/estimate/${l.token}`);
  const row = await one('SELECT * FROM field_estimators WHERE id=?', [l.id]);
  assert.equal(row.token_hash, hashToken(l.token));
  assert.equal(row.token_hint, l.token.slice(-6));
  assert.ok(!JSON.stringify(await q('SELECT * FROM field_estimators')).includes(l.token), 'the raw token is in no column');
  const page = await anon().get(`/estimate/${l.token}`);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /Get your roof estimate/);
  assert.match(page.headers['x-robots-tag'], /noindex/);
  for (const bad of ['short', 'x'.repeat(43), l.token.slice(0, 42), `${l.token}a`]) assert.equal((await anon().get(`/estimate/${bad}`)).statusCode, 404, bad);
  const fresh = await E.regenerateEstimator(t.scope, { id: l.id });
  assert.equal((await anon().get(`/estimate/${l.token}`)).statusCode, 404, 'a replaced link stops working');
  assert.equal((await anon().get(`/estimate/${fresh.token}`)).statusCode, 200);
  await E.setEstimatorActive(t.scope, { id: l.id, active: '0' });
  assert.equal((await anon().get(`/estimate/${fresh.token}`)).statusCode, 404, 'a disabled link answers 404');
  assert.equal((await post(fresh.token, lead())).statusCode, 404);
  await E.setEstimatorActive(t.scope, { id: l.id, active: '1' });
  assert.equal((await anon().get(`/estimate/${fresh.token}`)).statusCode, 200);
});

test('the request log masks the estimator token', async () => {
  const { redactUrl } = await import('../src/app.js');
  const token = crypto.randomBytes(32).toString('base64url');
  assert.doesNotMatch(redactUrl(`/estimate/${token}`), new RegExp(token));
});

test('lead capture: a contact, a deal in the default pipeline, a task, a job card and the "instant estimator" source, in the link owner\'s workspace', async () => {
  const t = await tenant('lead@est.test'); const other = await tenant('other@est.test');
  const l = await link(t, { questions: 'Is it leaking now?\nAny prior repairs?' });
  const body = lead({ q_0: 'Yes, over the kitchen', name: 'Hannah Homeowner' });
  const r = await post(l.token, body);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { received: true, price: null });
  const c = await one('SELECT * FROM crm_contacts WHERE project_id=?', [t.pid]);
  assert.equal(c.source, 'instant estimator'); assert.equal(c.email, body.email); assert.equal(Number(c.workspace_id), t.workspaceId);
  const deal = await one('SELECT o.*, s.position FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id WHERE o.project_id=?', [t.pid]);
  assert.equal(Number(deal.contact_id), Number(c.id)); assert.equal(Number((await one('SELECT is_default AS d FROM crm_pipelines p JOIN crm_stages s ON s.pipeline_id=p.id WHERE s.id=?', [deal.stage_id])).d), 1, 'the deal sits in the default pipeline (the job card may move it along the journey)'); assert.match(deal.title, /Hannah Homeowner/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE project_id=? AND contact_id=?', [t.pid, c.id])).n), 1);
  const note = await one('SELECT body FROM crm_notes WHERE contact_id=?', [c.id]);
  assert.match(note.body, /1427 Maple Lane/); assert.match(note.body, /Is it leaking now\? Yes, over the kitchen/);
  const sub = await one('SELECT * FROM field_estimator_submissions WHERE estimator_id=?', [l.id]);
  assert.equal(Number(sub.workspace_id), t.workspaceId); assert.equal(Number(sub.project_id), t.pid);
  assert.equal(sub.locked_reason, 'gate'); assert.equal(sub.shown_low_cents, null);
  const job = await one('SELECT * FROM field_jobs WHERE id=?', [sub.job_id]);
  assert.ok(job, 'a Field job card was made'); assert.equal(job.lead_source, 'instant estimator'); assert.equal(job.address, ADDRESS); assert.equal(Number(job.contact_id), Number(c.id));
  assert.equal((await one('SELECT name FROM crm_lead_sources WHERE project_id=? AND name=?', [t.pid, 'instant estimator'])).name, 'instant estimator');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=? AND source=?', [other.pid, 'instant estimator'])).n), 0, 'nothing lands in another tenant');
});

test('lead capture is idempotent on request_key, refuses a changed payload, a missing email, unknown JSON fields; the honeypot stores nothing', async () => {
  const t = await tenant('idem@est.test'); const l = await link(t);
  const body = lead();
  assert.equal((await post(l.token, body)).statusCode, 200);
  assert.equal((await post(l.token, body)).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [t.pid])).n), 1, 'a replay makes no second deal');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_estimator_submissions')).n), 1);
  assert.equal((await post(l.token, { ...body, address: '9 Other Street, Richmond, KY' })).statusCode, 409);
  const noEmail = await post(l.token, lead({ email: '' }));
  assert.equal(noEmail.statusCode, 400); assert.match(noEmail.json().error, /Email/);
  assert.equal((await post(l.token, { ...lead(), role: 'admin' })).statusCode, 400);
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n);
  const bot = await post(l.token, lead({ website: 'http://spam.example' }));
  assert.equal(bot.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n), before, 'the honeypot stores no contact');
  assert.equal((await post(l.token, lead({ request_key: 'not-a-uuid' }))).statusCode, 400);
});

test('a repeat homeowner keeps their contact; an existing contact is not overwritten', async () => {
  const t = await tenant('repeat@est.test'); const l = await link(t);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, source) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.pid, 'Existing Name', 'same@homes.example', '555-0199', 'manual']);
  assert.equal((await post(l.token, lead({ email: 'same@homes.example', name: 'Typed Differently' }))).statusCode, 200);
  const rows = await q('SELECT name, source, phone FROM crm_contacts WHERE project_id=?', [t.pid]);
  assert.equal(rows.length, 1); assert.equal(rows[0].name, 'Existing Name'); assert.equal(rows[0].source, 'manual');
});

test('rate limiting: the 21st submission from one address on one link is refused with 429', async () => {
  const t = await tenant('rate@est.test'); const l = await link(t);
  const b = anon();
  let last;
  for (let i = 0; i < 21; i += 1) last = await b.post(`/estimate/${l.token}`, { ...lead(), email: 'not-an-email' });
  assert.equal(last.statusCode, 429);
  assert.ok(last.headers['retry-after']);
});

test('GATE 1 locks the price: three verified measures is not a passing gate, even with a price and a roof', async () => {
  const t = await tenant('gate@est.test'); const l = await link(t);
  await typePrices(t); await passGate(t, 3); await drawnJob(t);
  const r = await post(l.token, lead());
  assert.deepEqual(r.json(), { received: true, price: null });
  const sub = await one('SELECT * FROM field_estimator_submissions');
  assert.equal(sub.locked_reason, 'gate'); assert.equal(sub.shown_low_cents, null);
  const html = await anon().post(`/estimate/${l.token}`, new URLSearchParams(lead()).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /We will contact you with your estimate/);
  assert.doesNotMatch(html.body, /\$\d/, 'no dollar amount in the page');
  assert.equal(await E.gatePasses(t.workspaceId), false);
});

test('GATE 2 locks the price: a passing gate and a roof, but the owner typed no price, or none for that roof type or slope', async () => {
  const t = await tenant('price@est.test'); const l = await link(t);
  await passGate(t); await drawnJob(t);
  assert.deepEqual(await E.listPrices(t.scope), [], 'nothing is seeded');
  assert.equal((await post(l.token, lead())).json().price, null);
  assert.equal((await one('SELECT locked_reason FROM field_estimator_submissions ORDER BY id DESC LIMIT 1')).locked_reason, 'no_price');
  await typePrices(t); // TPO, low slope only
  assert.equal((await post(l.token, lead({ material: 'pvc' }))).json().price, null);
  assert.equal((await post(l.token, lead({ pitch_band: 'steep' }))).json().price, null);
  assert.equal((await post(l.token, lead({ material: '' }))).json().price, null);
  assert.equal((await one('SELECT locked_reason FROM field_estimator_submissions ORDER BY id DESC LIMIT 1')).locked_reason, 'no_choice');
});

test('GATE 3 locks the price: a passing gate and a price, but no drawn roof for the address (typed and draft measures never count)', async () => {
  const t = await tenant('area@est.test'); const l = await link(t);
  await passGate(t); await typePrices(t);
  assert.equal((await post(l.token, lead())).json().price, null);
  assert.equal((await one('SELECT locked_reason FROM field_estimator_submissions ORDER BY id DESC LIMIT 1')).locked_reason, 'no_area');
  await drawnJob(t, { source: 'manual' });
  await drawnJob(t, { status: 'draft' });
  assert.equal((await post(l.token, lead())).json().price, null, 'a typed or draft measure is not a drawn roof');
  assert.equal((await one('SELECT locked_reason FROM field_estimator_submissions ORDER BY id DESC LIMIT 1')).locked_reason, 'no_area');
  await drawnJob(t, { address: '55 Elsewhere Court, Richmond, KY 40475' });
  assert.equal((await post(l.token, lead())).json().price, null, 'another address\'s roof is not this address');
});

test('all three hold: the range is the owner\'s typed prices times the drawn area, in cents, and is stored with the submission', async () => {
  const t = await tenant('show@est.test'); const l = await link(t);
  await passGate(t); await typePrices(t); await drawnJob(t, { area: 2000 });
  const r = await post(l.token, lead());
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { received: true, price: { low: '$9,000.00', high: '$11,000.00' } });
  const sub = await one('SELECT * FROM field_estimator_submissions');
  assert.equal(Number(sub.shown_low_cents), 900000); assert.equal(Number(sub.shown_high_cents), 1100000); assert.equal(sub.locked_reason, null);
  const ts = await post(l.token, lead({ address: ADDRESS.toUpperCase().replace(/,/g, '') }));
  assert.equal(ts.json().price.low, '$9,000.00', 'the address match ignores case and punctuation');
  const html = await anon().post(`/estimate/${l.token}`, new URLSearchParams(lead()).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  assert.match(html.body, /\$9,000\.00/); assert.match(html.body, /\$11,000\.00/);
});

test('"not sure" about the slope takes the band of the drawn roof; a steep roof with only a low-slope price shows nothing', async () => {
  const t = await tenant('band@est.test'); const l = await link(t);
  await passGate(t); await typePrices(t); const roof = await drawnJob(t, { area: 1500, pitch: 3 });
  assert.equal((await post(l.token, lead({ pitch_band: '' }))).json().price.low, '$6,750.00', '15 squares at the typed low price');
  await q('UPDATE field_measures SET totals=? WHERE id=?', [JSON.stringify(TOTALS(1500, 10)), roof.measureId]);
  assert.equal((await post(l.token, lead({ pitch_band: '' }))).json().price, null, 'the roof is steep and no steep price was typed');
});

test('the roof can also be found by a pin within 30 m of the geocoded address; farther, approximate or no answer does not', async () => {
  {
    const t = await tenant('pin@est.test'); const l = await link(t);
    await passGate(t); await typePrices(t);
    await drawnJob(t, { address: 'A different spelling of the street', lat: 37.7479, lng: -84.2947 });
    const est = await E.estimatorByToken(l.token);
    const near = async () => ({ lat: 37.74795, lng: -84.29471, precision: 'rooftop' });
    const far = async () => ({ lat: 37.7489, lng: -84.2947, precision: 'rooftop' }); // about 110 m north
    const rough = async () => ({ lat: 37.7479, lng: -84.2947, precision: 'approximate' });
    const none = async () => null;
    const boom = async () => { throw new Error('geocoder down'); };
    assert.equal((await E.submitEstimate(est, lead({ address: '1 New Street, Richmond, KY' }), { geocoder: near })).price.low_cents, 900000);
    for (const g of [far, rough, none, boom]) assert.equal((await E.submitEstimate(est, lead({ address: '2 New Street, Richmond, KY' }), { geocoder: g })).price, null);
    assert.equal((await E.submitEstimate(est, lead({ address: '3 New Street, Richmond, KY' }), { geocode: false, geocoder: near })).price, null, 'geocoding off finds nothing');
  }
});

test('tenant isolation: another workspace\'s verified roofs, prices and drawn roof never unlock this link', async () => {
  const a = await tenant('a@est.test'); const b = await tenant('b@est.test');
  const la = await link(a);
  await passGate(b); await typePrices(b); await drawnJob(b);
  const r = await post(la.token, lead());
  assert.equal(r.json().price, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=? AND source=?', [b.pid, 'instant estimator'])).n), 0);
  assert.equal((await one('SELECT locked_reason FROM field_estimator_submissions')).locked_reason, 'gate');
  await assert.rejects(E.setEstimatorActive(b.scope, { id: la.id, active: '0' }), { statusCode: 404 });
  await assert.rejects(E.regenerateEstimator(b.scope, { id: la.id }), { statusCode: 404 });
  assert.equal((await anon().get(`/estimate/${la.token}`)).statusCode, 200, 'tenant B did not turn A\'s link off');
});

test('owner prices: dollars become integer cents; a half pair, a bad number or a high below the low is refused; a blank pair removes the row', async () => {
  const t = await tenant('prices@est.test');
  assert.deepEqual(await E.listPrices(t.scope), []);
  await E.savePrices(t.scope, { low_tpo_low: '450.50', high_tpo_low: '$1,550', low_shingle_medium: '350', high_shingle_medium: '550.07' });
  assert.deepEqual((await E.listPrices(t.scope)).sort((x, y) => x.material.localeCompare(y.material)), [
    { material: 'shingle', pitch_band: 'medium', low_cents_per_sq: 35000, high_cents_per_sq: 55007 },
    { material: 'tpo', pitch_band: 'low', low_cents_per_sq: 45050, high_cents_per_sq: 155000 },
  ]);
  for (const bad of [{ low_pvc_low: '450' }, { low_pvc_low: 'abc', high_pvc_low: '5' }, { low_pvc_low: '600', high_pvc_low: '500' }, { low_pvc_low: '0', high_pvc_low: '0' }, { low_pvc_low: '4.505', high_pvc_low: '600' }]) {
    await assert.rejects(E.savePrices(t.scope, bad), { statusCode: 400 }, JSON.stringify(bad));
  }
  assert.equal((await E.listPrices(t.scope)).length, 2, 'refused saves change nothing');
  await E.savePrices(t.scope, { low_tpo_low: '', high_tpo_low: '' });
  assert.equal((await E.listPrices(t.scope)).length, 1);
  await E.savePrices(t.scope, {});
  assert.equal((await E.listPrices(t.scope)).length, 1, 'fields that are not on the form are left alone');
  const raw = await one('SELECT low_cents_per_sq FROM field_estimator_prices WHERE material=?', ['shingle']);
  assert.ok(Number.isInteger(Number(raw.low_cents_per_sq)));
});

test('settings page: the owner makes a link (shown once), types prices, turns it off; the tool JSON carries the gate status', async () => {
  const t = await tenant('page@est.test');
  const url = `/field/estimator?format=json&project=${t.pid}`;
  const first = await t.b.get(url);
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().extra.gate.passes, false); assert.equal(first.json().extra.gate.required, 4); assert.deepEqual(first.json().extra.prices, []);
  const made = await t.b.post(url, { action: 'create-link', name: 'Yard sign', questions: 'Any leaks?' });
  assert.equal(made.statusCode, 200, made.body);
  const path_ = made.json().result.path;
  assert.match(path_, /^\/estimate\/[A-Za-z0-9_-]{43}$/);
  assert.equal((await anon().get(path_)).statusCode, 200);
  const again = await t.b.get(url);
  assert.ok(!again.body.includes(path_.split('/')[2]), 'the token is not shown again');
  assert.equal(again.json().extra.links[0].name, 'Yard sign');
  const saved = await t.b.post(url, { action: 'save-prices', low_tpo_low: '450', high_tpo_low: '550' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal((await E.listPrices(t.scope))[0].low_cents_per_sq, 45000);
  const off = await t.b.post(url, { action: 'set-active', id: String(again.json().extra.links[0].id), active: '0' });
  assert.equal(off.statusCode, 200, off.body);
  assert.equal((await anon().get(path_)).statusCode, 404);
  const html = await t.b.get(`/field/estimator?project=${t.pid}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Your prices per roofing square/);
});

test('settings page output is escaped: a link name with markup is text', async () => {
  const t = await tenant('xss@est.test');
  await E.createEstimator(t.scope, { name: '<script>alert(1)</script>', questions: '<img src=x onerror=alert(2)>' });
  const html = await t.b.get(`/field/estimator?project=${t.pid}`);
  assert.equal(html.statusCode, 200, html.body);
  assert.doesNotMatch(html.body, /<script>alert\(1\)/); assert.doesNotMatch(html.body, /<img src=x/);
  assert.match(html.body, /&lt;script&gt;/);
  const fresh = await E.regenerateEstimator(t.scope, { id: (await E.listEstimators(t.scope))[0].id });
  const page = await anon().get(fresh.path);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /<img src=x/);
});

test('permissions: no money.view cannot read or write; money.view alone reads but every change is refused (403) and changes nothing', async () => {
  const t = await tenant('perm@est.test');
  const crew = await member(t, 'crew@est.test', ['jobs.view']);
  const viewer = await member(t, 'viewer@est.test', ['jobs.view', 'money.view']);
  const editor = await member(t, 'editor@est.test', ['jobs.view', 'money.view', 'money.edit']);
  const url = `/field/estimator?format=json&project=${t.pid}`;
  const noRead = await crew.get(url);
  assert.equal(noRead.statusCode, 403, noRead.body); assert.match(noRead.json().message, /money\.view/);
  assert.equal((await crew.get(`/field/estimator?project=${t.pid}`)).statusCode, 403);
  for (const payload of [{ action: 'create-link', name: 'Sneaky' }, { action: 'save-prices', low_tpo_low: '1', high_tpo_low: '2' }]) assert.equal((await crew.post(url, payload)).statusCode, 403);
  assert.equal((await viewer.get(url)).statusCode, 200);
  for (const payload of [{ action: 'create-link', name: 'Sneaky' }, { action: 'save-prices', low_tpo_low: '1', high_tpo_low: '2' }, { action: 'set-active', id: '1', active: '0' }, { action: 'regen-link', id: '1' }]) {
    const r = await viewer.post(url, payload);
    assert.equal(r.statusCode, 403, `${payload.action}: ${r.body}`); assert.match(r.json().error, /money\.edit/);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_estimators')).n), 0);
  assert.deepEqual(await E.listPrices(t.scope), []);
  assert.equal((await editor.post(url, { action: 'create-link', name: 'Allowed' })).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_estimators')).n), 1);
});

test('permissions: a logged-out visitor cannot open the settings page, and the public page needs no login', async () => {
  const t = await tenant('anon@est.test'); const l = await link(t);
  const settings = await anon().get(`/field/estimator?format=json&project=${t.pid}`);
  assert.equal(settings.statusCode, 401, settings.body);
  assert.equal((await anon().get(`/estimate/${l.token}`)).statusCode, 200);
});

// ---------- embed, QR code, framing ----------
test('embed route: it renders the same form, and only it may be framed by other sites; every other route keeps its framing rules', async () => {
  const t = await tenant('embed@est.test'); const l = await link(t);
  const emb = await anon().get(`/estimate/${l.token}/embed`);
  assert.equal(emb.statusCode, 200, emb.body);
  assert.match(emb.body, /Get your roof estimate/);
  assert.match(emb.headers['content-security-policy'], /frame-ancestors \*/);
  assert.match(emb.headers['content-security-policy'], /default-src 'none'/);
  assert.doesNotMatch(emb.body, /<script/i, 'the embed page runs no script');
  const full = await anon().get(`/estimate/${l.token}`);
  assert.equal(full.headers['content-security-policy'], "frame-ancestors 'self'", 'the full page can only be framed by itself');
  for (const url of ['/login', '/healthz', `/f/${'a'.repeat(32)}`]) {
    const r = await anon().get(url);
    assert.doesNotMatch(String(r.headers['content-security-policy'] || ''), /frame-ancestors \*/, `${url} is not frameable by other sites`);
  }
  assert.equal((await anon().get('/estimate/short/embed')).statusCode, 404);
  assert.equal((await anon().get(`/estimate/${'A'.repeat(43)}/embed`)).statusCode, 404);
  await E.setEstimatorActive(t.scope, { id: l.id, active: '0' });
  assert.equal((await anon().get(`/estimate/${l.token}/embed`)).statusCode, 404, 'a turned-off link is off in the frame too');
});

test('embed form posts without a cookie (a cross-site frame sends none) and still captures the lead; a logged-in post still needs CSRF', async () => {
  const t = await tenant('embedpost@est.test'); const l = await link(t);
  const body = lead();
  const r = await app.inject({ method: 'POST', url: `/estimate/${l.token}/embed`, payload: body, headers: { origin: 'null' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.headers['content-security-policy'], /frame-ancestors \*/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=? AND source=?', [t.pid, 'instant estimator'])).n), 1);
  const html = await app.inject({ method: 'POST', url: `/estimate/${l.token}/embed`, payload: new URLSearchParams(lead()).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null' } });
  assert.equal(html.statusCode, 200, html.body); assert.match(html.body, /We will contact you with your estimate/);
  // The exemption is for logged-out visitors only: a session without a CSRF token is refused.
  const cookie = t.b.cookie();
  const forged = await app.inject({ method: 'POST', url: `/estimate/${l.token}/embed`, payload: lead(), headers: { cookie } });
  assert.equal(forged.statusCode, 403, forged.body);
  // Other public posts keep their CSRF check.
  const other = await app.inject({ method: 'POST', url: `/f/${'a'.repeat(32)}`, payload: lead() });
  assert.equal(other.statusCode, 403);
});

test('the loader script is public, served as JavaScript with no data of ours in it, and builds a sandboxed frame', async () => {
  const r = await anon().get('/widgets/estimate.js');
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /javascript/); assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(r.body, /sandbox/); assert.match(r.body, /\/embed/); assert.doesNotMatch(r.body, /token_hash|workspace/);
});

test('settings page: a new link shows its QR code (PNG and SVG downloads that decode) and both embed snippets, once', async () => {
  const t = await tenant('qr@est.test');
  const url = `/field/estimator?format=json&project=${t.pid}`;
  const made = await t.b.post(url, { action: 'create-link', name: 'Yard sign' });
  assert.equal(made.statusCode, 200, made.body);
  const kit = made.json().extra.one_time;
  const token = kit.token;
  assert.equal(kit.url, `http://localhost:3000/estimate/${token}`);
  const png = Buffer.from(kit.qr_png_uri.replace(/^data:image\/png;base64,/, ''), 'base64');
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const { qrPng } = await import('../src/field/qr-png.js');
  assert.deepEqual(png, qrPng(kit.url), 'the PNG encodes the link');
  const svg = Buffer.from(kit.qr_svg_uri.replace(/^data:image\/svg\+xml;base64,/, ''), 'base64').toString();
  assert.match(svg, /^<svg xmlns=/);
  assert.ok(kit.iframe.includes(`/estimate/${token}/embed`) && kit.iframe.includes(`sandbox="${SANDBOX}"`));
  assert.ok(kit.script.includes('/widgets/estimate.js') && kit.script.includes(`data-token="${token}"`));
  const html = await t.b.post(`/field/estimator?project=${t.pid}`, { action: 'regen-link', id: String(made.json().result.id) });
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /Download PNG/); assert.match(html.body, /Download SVG/); assert.match(html.body, /data:image\/png;base64,/);
  assert.match(html.body, /&lt;iframe src=/, 'the snippets are shown as escaped text');
  assert.equal((await anon().get(`/estimate/${token}/embed`)).statusCode, 404, 'the replaced link no longer opens');
  const later = await t.b.get(`/field/estimator?project=${t.pid}`);
  assert.doesNotMatch(later.body, /data:image\/png;base64,/, 'no QR code or token on later visits');
});
