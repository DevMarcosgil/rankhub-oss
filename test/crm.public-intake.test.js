// HTTP intake: HMAC, new_lead, consent evidence, 429 after a duplicate, brand binding.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { one, q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { signatureHex, CONSENT_VERSION } = await import('../src/crm/public-intake.js');

const SECRET = 'intake-test-secret-32bytes-minimum-xxxx';
const GORGE = 'gorge-test-secret-32bytes-minimum-yyyy';
let app;
let nonceN = 0;

before(async () => {
  assert.ok(ok, 'test database must be available');
  process.env.MG_INTAKE_SECRETS_JSON = JSON.stringify({
    'acmeroofing.example': SECRET,
    'acmelistings.example': GORGE,
  });
  process.env.MG_INTAKE_RATE_LIMIT = '30';
  delete process.env.MG_INTAKE_PROJECT_MAP;
  app = await buildApp({ logger: false });
});
after(async () => {
  delete process.env.MG_INTAKE_SECRETS_JSON;
  delete process.env.MG_INTAKE_PROJECT_MAP;
  await closePool();
});
beforeEach(async () => {
  await resetTables();
  process.env.MG_INTAKE_RATE_LIMIT = '30';
  const { workspaceId } = await createWorkspaceWithOwner({ email: `intake-${Date.now()}@example.com`, password: 'longenough123', workspaceName: 'Intake' });
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', 'acmeroofing.example']);
});

function body(over = {}) {
  const fields = { name: 'Ada', email: 'ada@example.com', phone: '(270) 555-0199', message: 'Need a roof', ...(over.fields || {}) };
  const consent = {
    sms_consent: false,
    consent_basis: 'callback-only',
    consent_version: CONSENT_VERSION,
    consent_timestamp: '2026-11-10T14:00:00Z',
    consent_url: 'https://acmeroofing.example/contact/',
    ip_hash: crypto.randomBytes(32).toString('hex'),
    text: '',
    ...(over.consent || {}),
  };
  return JSON.stringify({
    schema_version: '1.0',
    idempotency_key: over.idempotency_key || crypto.randomUUID(),
    site: over.site || 'acmeroofing.example',
    site_key: over.site_key || 'crr',
    brand: over.brand || 'crr',
    vertical: over.vertical || 'trades',
    form: { plugin: 'fluentform_4', form_id: '4', page_url: 'https://acmeroofing.example/contact/', page_path: '/contact/', ga4_form_id: over.ga4_form_id, ...(over.form || {}) },
    submitted_at: '2026-11-10T14:00:00Z',
    fields,
    consent,
    meta: { user_agent_hash: crypto.randomBytes(32).toString('hex'), dry_run: false, ...(over.meta || {}) },
    ...(over.attribution ? { attribution: over.attribution } : {}),
  });
}

function post(raw, { site = 'acmeroofing.example', secret = SECRET, ts, nonce, extra = {} } = {}) {
  const timestamp = ts || String(Math.floor(Date.now() / 1000));
  const n = nonce || crypto.randomBytes(16).toString('hex');
  return app.inject({
    method: 'POST',
    url: '/api/public/intake',
    headers: {
      'content-type': 'application/json',
      'x-mg-site': site,
      'x-mg-timestamp': timestamp,
      'x-mg-nonce': n,
      'x-mg-signature': signatureHex(timestamp, n, raw, secret),
      ...extra,
    },
    payload: raw,
  });
}

test('an unsigned post is 401, not 404', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/public/intake', headers: { 'content-type': 'application/json' }, payload: '{}' });
  assert.equal(res.statusCode, 401);
  assert.equal(res.json().error, 'unauthorized');
});

test('a bad signature, a skewed timestamp and an unknown site are 401', async () => {
  const raw = body();
  const bad = await post(raw, { secret: 'not-the-real-secret-but-long-enough-ok' });
  assert.equal(bad.statusCode, 401);
  const old = await post(raw, { ts: '1000000000', nonce: 'aa'.repeat(16) });
  assert.equal(old.statusCode, 401);
  const unknown = await post(body({ site: 'example.com', site_key: 'crr', brand: 'crr' }), { site: 'example.com' });
  assert.equal(unknown.statusCode, 401);
});

test('a signed CRR body that claims the realty brand is refused', async () => {
  const res = await post(body({ brand: 'realty', site_key: 'realty' }));
  assert.equal(res.statusCode, 422);
  assert.ok(res.json().fields.includes('brand'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n), 0);
});

test('sms consent with an empty label is 422 and creates no lead', async () => {
  const res = await post(body({ consent: { sms_consent: true, consent_basis: 'pewc_checkbox', text: '' } }));
  assert.equal(res.statusCode, 422);
  assert.ok(res.json().fields.includes('consent_text'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities')).n), 0);
});

test('a callback lead lands on new_lead with the basis, zone and attribution that were sent', async () => {
  const raw = body({
    attribution: { soi_gclid: 'gclid-1', soi_utm_source: 'google', _wp_http_referer: 'https://secret.example/admin' },
    ga4_form_id: 'fluentform_4',
    meta: { trap: 'stale' },
  });
  const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  const res = await post(raw);
  assert.equal(res.statusCode, 202);
  const json = res.json();
  assert.equal(json.ok, true);
  assert.equal(json.created, true);
  assert.equal(json.dry_run, false);
  const stage = await one("SELECT s.journey_step FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id WHERE o.id=?", [json.lead_id]);
  assert.equal(stage.journey_step, 'new_lead');
  const row = await one('SELECT * FROM public_intake_leads WHERE public_lead_id=?', [json.lead_id]);
  assert.equal(row.consent_basis, 'callback-only');
  assert.equal(row.brand, 'crr');
  assert.equal(row.site_key, 'crr');
  assert.equal(row.entity_named, 'Acme Roofing');
  assert.equal(row.channel_scope, '["call","email"]');
  assert.equal(row.internal_dnc_status, 'unchecked');
  assert.equal(row.recipient_tz, 'America/Chicago');
  assert.equal(row.recipient_tz_source, 'area_code');
  assert.equal(row.brand_route, null);
  assert.equal(row.ga4_form_id, 'fluentform_4');
  assert.equal(row.trap, 'stale');
  assert.equal(day(row.consent_retain_until), '2031-11-10');
  assert.equal(day(row.ebr_inquiry_expires_on), '2027-02-10');
  assert.deepEqual(JSON.parse(row.attribution), { soi_gclid: 'gclid-1', soi_utm_source: 'google' });
  assert.equal(JSON.stringify(row).includes(SECRET), false);
  const contact = await one('SELECT phone, timezone FROM crm_contacts WHERE id=?', [row.contact_id]);
  assert.equal(contact.phone, '+12705550199');
  assert.equal(contact.timezone, 'America/Chicago');
  const granted = await one('SELECT COUNT(*) AS n FROM crm_consent WHERE status=?', ['granted']);
  assert.equal(Number(granted.n), 0);
});

test('sms-request-only is kept, and pewc does not lift an existing stop', async () => {
  const request = await post(body({ consent: { sms_consent: true, consent_basis: 'sms-request-only', text: 'Text me about this request at the number above.' } }));
  assert.equal(request.statusCode, 202);
  const basis = await one('SELECT consent_basis FROM public_intake_leads WHERE public_lead_id=?', [request.json().lead_id]);
  assert.equal(basis.consent_basis, 'sms-request-only');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_consent WHERE status=?', ['granted'])).n), 0);

  const ws = await one('SELECT workspace_id, id AS project_id FROM projects LIMIT 1');
  const stopped = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source) VALUES (?,?,?,?,?)', [ws.workspace_id, ws.project_id, 'Stopped', '+18595550100', 'form']);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,?,?,?,?,'revoked',1,'Replied STOP')", [stopped.insertId, 'sms', ws.workspace_id, ws.project_id, '+18595550100']);
  const pewc = await post(body({
    fields: { name: 'Stopped', email: '', phone: '+18595550100', message: '' },
    consent: { sms_consent: true, consent_basis: 'pewc_checkbox', text: 'Yes, text me.' },
  }));
  assert.equal(pewc.statusCode, 202);
  const still = await one('SELECT status, suppressed FROM crm_consent WHERE contact_id=?', [stopped.insertId]);
  assert.equal(still.status, 'revoked');
  assert.equal(Number(still.suppressed), 1);
  const saved = await one('SELECT consent_basis, recipient_tz FROM public_intake_leads WHERE public_lead_id=?', [pewc.json().lead_id]);
  assert.equal(saved.consent_basis, 'pewc_checkbox');
  assert.equal(saved.recipient_tz, 'America/New_York');
});

test('a duplicate is 202 even after the rate limit, and a new lead is then 429', async () => {
  process.env.MG_INTAKE_RATE_LIMIT = '1';
  const ip = '11'.repeat(32);
  const raw = body({ fields: { phone: '(502) 555-0100' }, consent: { ip_hash: ip } });
  const first = await post(raw);
  assert.equal(first.statusCode, 202);
  assert.equal(first.json().created, true);
  const again = await post(raw);
  assert.equal(again.statusCode, 202);
  assert.equal(again.json().created, false);
  assert.equal(again.json().lead_id, first.json().lead_id);
  const third = await post(body({ fields: { phone: '(502) 555-0101' }, consent: { ip_hash: ip } }));
  assert.equal(third.statusCode, 429);
  assert.equal(third.json().error, 'rate_limited');
  process.env.MG_INTAKE_RATE_LIMIT = '30';
});

test('the same nonce with a different body is 409, and the same idempotency key with a different body is 409', async () => {
  const raw = body();
  const nonce = 'bb'.repeat(16);
  const first = await post(raw, { nonce });
  assert.equal(first.statusCode, 202);
  const same = await post(raw, { nonce });
  assert.equal(same.statusCode, 202);
  assert.equal(same.json().created, false);
  const other = body({ idempotency_key: crypto.randomUUID() });
  const replay = await post(other, { nonce });
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.json().error, 'nonce_replay');

  const key = crypto.randomUUID();
  const a = body({ idempotency_key: key, fields: { message: 'one' } });
  const b = body({ idempotency_key: key, fields: { message: 'two' } });
  assert.equal((await post(a)).statusCode, 202);
  const conflict = await post(b);
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error, 'idempotency_conflict');
});

test('a dry run and the test marker create no lead', async () => {
  const header = await post(body(), { extra: { 'x-mg-dry-run': '1' } });
  assert.equal(header.statusCode, 202);
  assert.equal(header.json().dry_run, true);
  assert.equal(header.json().created, false);
  const marked = await post(body({ fields: { message: 'Please ignore [TEST-RELEASE-DESK]' } }));
  assert.equal(marked.statusCode, 202);
  assert.equal(marked.json().dry_run, true);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM public_intake_leads WHERE dry_run=1')).n), 2);
});

test('a known site with no project is 422, and an unhandled fault is 500 without the secret', async () => {
  const raw = body({ site: 'acmelistings.example', site_key: 'gorge', brand: 'gorge', vertical: 'realty' });
  const missing = await post(raw, { site: 'acmelistings.example', secret: GORGE });
  assert.equal(missing.statusCode, 422);
  assert.ok(missing.json().fields.includes('site_unmapped'));
  const fault = await post(body(), { extra: { 'x-mg-test-fault': '1' } });
  assert.equal(fault.statusCode, 500);
  assert.equal(fault.json().error, 'server_error');
  assert.equal(fault.body.includes(SECRET), false);
  assert.equal(fault.body.includes('ada@example.com'), false);
});

test('a missing email and phone is 422', async () => {
  nonceN += 1;
  const res = await post(body({ fields: { email: '', phone: '', name: 'Ada' } }));
  assert.equal(res.statusCode, 422);
  assert.ok(res.json().fields.includes('email_or_phone'));
  assert.equal(nonceN > 0, true);
});
