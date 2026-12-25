// Signature, consent shape and payload rules for POST /api/public/intake. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ATTRIBUTION_KEYS, CONSENT_VERSION, CONSENT_RETAIN_YEARS, INQUIRY_MONTHS, LOG_RETAIN_DAYS,
  attributionOf, consentRecord, loadSecrets, publicError, safeLog, shiftUtc, signatureHex, siteFor,
  trapOf, validatePayload, verifyHmac,
} from '../src/crm/public-intake.js';
import { recipientZone } from '../src/crm/intake-zones.js';

const SECRET = 'parity-test-secret-32bytes-minimum-xxxxxxxx';
const TS = '1731241200';
const NONCE = '6a2f9c1e0b7741a0ad3e5f8c7b1d2468';
const BODY = '{"schema_version":"1.0","idempotency_key":"11111111-2222-4333-8444-555555555555","site":"acmelistings.example","fields":{"email":"test@example.com"}}';
const VECTOR = '9dc8be43ab4382516d1aab5c37fa32febaa12747d3ed4346e00ae454225e1691';

test('HMAC matches the PHP signer vector and rejects a wrong signature or a changed body', () => {
  const sig = signatureHex(TS, NONCE, BODY, SECRET);
  assert.equal(sig, VECTOR);
  assert.equal(verifyHmac(TS, NONCE, BODY, SECRET, VECTOR), true);
  assert.equal(verifyHmac(TS, NONCE, BODY, SECRET, '00'.repeat(32)), false);
  assert.equal(verifyHmac(TS, NONCE, BODY + 'x', SECRET, VECTOR), false);
  assert.equal(verifyHmac(TS, NONCE, BODY, SECRET, VECTOR.slice(0, 10)), false);
});

test('recipient time zone comes from the number or a stated zone, never a single office default', () => {
  assert.deepEqual(recipientZone({ phone: '(270) 555-0199' }), { tz: 'America/Chicago', source: 'area_code' });
  assert.deepEqual(recipientZone({ phone: '+18595550100' }), { tz: 'America/New_York', source: 'area_code' });
  assert.deepEqual(recipientZone({ phone: '+19995550100' }), { tz: null, source: 'unconfirmed' });
  assert.deepEqual(recipientZone({}), { tz: null, source: 'unconfirmed' });
  assert.deepEqual(recipientZone({ stated: 'America/Chicago', phone: '+18595550100' }), { tz: 'America/Chicago', source: 'stated' });
  assert.equal(recipientZone({ stated: 'Not/AZone', phone: '' }).tz, null);
});

function sample(over = {}) {
  return {
    schema_version: '1.0',
    idempotency_key: '11111111-2222-4333-8444-555555555555',
    site: 'acmeroofing.example',
    site_key: 'crr',
    brand: 'crr',
    vertical: 'trades',
    form: { plugin: 'fluentform_4', form_id: '4', page_url: 'https://acmeroofing.example/contact/', page_path: '/contact/', ga4_form_id: 'fluentform_4' },
    submitted_at: '2026-11-10T14:00:00Z',
    fields: { name: 'Ada', email: 'ada@example.com', phone: '(270) 555-0199', message: 'Need a roof' },
    consent: {
      sms_consent: false,
      consent_basis: 'callback-only',
      consent_version: CONSENT_VERSION,
      consent_timestamp: '2026-11-10T14:00:00Z',
      consent_url: 'https://acmeroofing.example/contact/',
      ip_hash: 'ab'.repeat(32),
      text: '',
    },
    meta: { user_agent_hash: 'cd'.repeat(32), dry_run: false },
    ...over,
  };
}

test('sms consent with an empty label is rejected and the basis is stored as sent', () => {
  const site = siteFor('acmeroofing.example');
  const empty = sample();
  empty.consent.sms_consent = true;
  empty.consent.consent_basis = 'pewc_checkbox';
  empty.consent.text = '   ';
  assert.ok(validatePayload(empty, site).includes('consent_text'));
  const requestOnly = sample();
  requestOnly.consent.sms_consent = true;
  requestOnly.consent.consent_basis = 'sms-request-only';
  requestOnly.consent.text = 'Text me about this request at the number above.';
  assert.deepEqual(validatePayload(requestOnly, site), []);
  const row = consentRecord(requestOnly, site);
  assert.equal(row.consent_basis, 'sms-request-only');
  assert.equal(row.consent_text, 'Text me about this request at the number above.');
  assert.equal(row.consent_version, CONSENT_VERSION);
  assert.equal(row.entity_named, 'Acme Roofing');
  assert.equal(row.exception_covers, 'Acme Roofing only');
  assert.equal(row.channel_scope, '["call","text","email"]');
  assert.equal(row.internal_dnc_status, 'unchecked');
  assert.equal(row.recipient_tz, 'America/Chicago');
  assert.equal(row.recipient_tz_source, 'area_code');
  assert.equal(row.brand_route, null);
  assert.equal(row.ga4_form_id, 'fluentform_4');
  assert.equal(row.ebr_inquiry_expires_on, '2027-02-10');
  assert.equal(row.consent_retain_until, '2031-11-10');
  assert.equal(CONSENT_RETAIN_YEARS, 5);
  assert.equal(INQUIRY_MONTHS, 3);
  assert.equal(LOG_RETAIN_DAYS, 90);
  assert.match(row.consent_source, /^web form acmeroofing.example fluentform_4 4 \/contact\/$/);
});

test('a checked box can name its own channel list, and a callback stays call and email', () => {
  const site = siteFor('acmeroofing.example');
  const callback = consentRecord(sample(), site);
  assert.equal(callback.consent_basis, 'callback-only');
  assert.equal(callback.channel_scope, '["call","email"]');
  assert.equal(callback.channel_note, 'reply to this inquiry only');
  const custom = sample();
  custom.consent.channel_scope = ['call'];
  assert.equal(consentRecord(custom, site).channel_scope, '["call"]');
  const bad = sample();
  bad.consent.sms_consent = true;
  bad.consent.consent_basis = 'callback-only';
  bad.consent.text = 'Yes';
  assert.ok(validatePayload(bad, site).includes('consent_basis'));
  const unknown = sample();
  unknown.consent.consent_basis = 'verbal';
  assert.ok(validatePayload(unknown, site).includes('consent_basis'));
});

test('the site secret only fits that site brand', () => {
  const site = siteFor('acmeroofing.example');
  const other = sample();
  other.brand = 'realty';
  other.site_key = 'realty';
  assert.ok(validatePayload(other, site).includes('brand'));
  assert.ok(validatePayload(other, site).includes('site_key'));
  assert.equal(siteFor('www.acmeroofing.example').brand, 'crr');
  assert.equal(siteFor('acmesummit.example'), null);
});

test('attribution keeps the soi fields and a trap is stored without failing the lead', () => {
  const payload = sample();
  payload.attribution = { soi_gclid: 'abc', soi_utm_source: 'google', _fluentformnonce: 'secret-looking', ignored: 'no' };
  payload.meta.trap = 'stale';
  const attr = attributionOf(payload);
  assert.deepEqual(attr.value, { soi_gclid: 'abc', soi_utm_source: 'google' });
  assert.equal(ATTRIBUTION_KEYS.includes('soi_gclid'), true);
  assert.equal(trapOf(payload.meta), 'stale');
  assert.equal(trapOf({ trap: { bad: true } }), null);
  const tooLong = sample();
  tooLong.attribution = { soi_gclid: 'x'.repeat(513) };
  assert.ok(validatePayload(tooLong, siteFor('acmeroofing.example')).includes('attribution'));
  assert.equal(consentRecord(payload, siteFor('acmeroofing.example')).trap, 'stale');
});

test('logs and secret loading drop secrets, and an unhandled error is 500', () => {
  const rows = [];
  safeLog((row) => rows.push(row), 'accepted', { site: 'acmeroofing.example', created: true, email: 'ada@example.com', secret: SECRET, fields: ['consent_text', 'not a field'] });
  assert.deepEqual(rows[0], { msg: 'accepted', site: 'acmeroofing.example', created: true, fields: ['consent_text'] });
  assert.equal(JSON.stringify(rows).includes(SECRET), false);
  assert.equal(JSON.stringify(rows).includes('ada@example.com'), false);
  const loaded = loadSecrets(JSON.stringify({ 'WWW.acmeroofing.example': 'short', 'acmelistings.example': SECRET }));
  assert.equal(loaded['acmeroofing.example'], undefined);
  assert.equal(typeof loaded['acmelistings.example'].secret, 'string');
  assert.equal(loadSecrets('{').invalid, true);
  assert.deepEqual(publicError({ statusCode: 413 }), { status: 422, body: { ok: false, error: 'invalid_json', fields: ['body'] } });
  assert.deepEqual(publicError(new Error('intake_fault ' + SECRET)), { status: 500, body: { ok: false, error: 'server_error' } });
  assert.equal(shiftUtc('2026-01-31T00:00:00Z', { months: 1 }), '2026-02-28');
});
