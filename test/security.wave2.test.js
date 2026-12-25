import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  verifyHmacSignature,
  verifyTimestampedWebhook,
  detectMagicFileType,
  sanitizeUploadFilename,
  validateUploadFile,
  sanitizeSqlSort,
  assertSafeRegexPattern,
} from '../src/security/webhook-and-upload-guard.js';
import {
  assertTenantScope,
  assertActingAsAllowed,
  authorizeFacilityPortalKey,
} from '../src/security/tenant-and-acting-guard.js';

test('verifyHmacSignature fails closed on empty secret and verifies valid sha256 HMAC', () => {
  const secret = 'whsec_test_super_secret_key_12345';
  const raw = JSON.stringify({ event: 'invoice.paid', amount: 5000 });
  const goodSig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');

  assert.equal(verifyHmacSignature({ rawBody: raw, signatureHeader: goodSig, secret }), true);
  assert.equal(verifyHmacSignature({ rawBody: raw, signatureHeader: goodSig, secret: '' }), false);
  assert.equal(verifyHmacSignature({ rawBody: raw + ' ', signatureHeader: goodSig, secret }), false);
  assert.equal(verifyHmacSignature({ rawBody: raw, signatureHeader: 'sha256=deadbeef', secret }), false);
});

test('verifyTimestampedWebhook blocks replayed webhooks outside 5-minute tolerance', () => {
  const secret = 'whsec_replay_test_secret_98765';
  const raw = '{"id":"evt_1"}';
  const now = 1765450000;
  const freshTs = now - 60;
  const staleTs = now - 600;

  const sign = (ts) => 'v1=' + crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');

  assert.deepEqual(
    verifyTimestampedWebhook({ rawBody: raw, timestampSec: freshTs, signatureHeader: sign(freshTs), secret, nowSec: now }),
    { ok: true }
  );
  assert.deepEqual(
    verifyTimestampedWebhook({ rawBody: raw, timestampSec: staleTs, signatureHeader: sign(staleTs), secret, nowSec: now }),
    { ok: false, reason: 'timestamp_out_of_window' }
  );
});

test('validateUploadFile sniffs magic bytes and blocks SVG/HTML/path-traversal spoofing', () => {
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
  const pdfBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj');

  assert.equal(detectMagicFileType(pngBuf), 'image/png');
  assert.equal(detectMagicFileType(pdfBuf), 'application/pdf');
  assert.equal(detectMagicFileType(svgBuf), 'dangerous/active-markup');

  assert.equal(sanitizeUploadFilename('../../etc/passwd\x00.png'), 'passwd.png');

  const ok = validateUploadFile({ buffer: pngBuf, filename: 'roof-photo.png' });
  assert.equal(ok.ok, true);
  assert.equal(ok.detectedMime, 'image/png');

  const spoofedSvg = validateUploadFile({ buffer: svgBuf, filename: 'logo.png' });
  assert.equal(spoofedSvg.ok, false);
  assert.equal(spoofedSvg.code, 'UPLOAD_ACTIVE_MARKUP');

  const badExt = validateUploadFile({ buffer: pngBuf, filename: 'evil.svg' });
  assert.equal(badExt.ok, false);
  assert.equal(badExt.code, 'UPLOAD_BLOCKED_EXTENSION');
});

test('sanitizeSqlSort and assertSafeRegexPattern block SQLi and ReDoS patterns', () => {
  const allow = { created: 'o.created_at DESC', amount: 'o.amount_cents DESC' };
  assert.equal(sanitizeSqlSort('amount', allow, 'created').sql, 'o.amount_cents DESC');
  assert.equal(sanitizeSqlSort('1; DROP TABLE users--', allow, 'created').sql, 'o.created_at DESC');

  assert.equal(assertSafeRegexPattern('^roofing-[0-9]{1,4}$'), '^roofing-[0-9]{1,4}$');
  assert.throws(() => assertSafeRegexPattern('(a+)+$'), { code: 'REGEX_REDOS' });
  assert.throws(() => assertSafeRegexPattern('(a)\\1+'), { code: 'REGEX_BACKREF' });
  assert.throws(() => assertSafeRegexPattern('a{1,9999}'), { code: 'REGEX_QUANTIFIER_LIMIT' });
});

test('assertTenantScope blocks cross-workspace and cross-project IDOR attempts', () => {
  const auth = { workspace: { id: 10 }, user: { id: 5, role: 'owner' } };
  const owned = new Set([21, 22]);

  assert.deepEqual(
    assertTenantScope({ auth, requestedWorkspaceId: 10, requestedProjectId: 22, ownedProjectIds: owned }),
    { workspaceId: 10, projectId: 22 }
  );
  assert.throws(
    () => assertTenantScope({ auth, requestedWorkspaceId: 11, requestedProjectId: 22, ownedProjectIds: owned }),
    { code: 'TENANT_WORKSPACE_MISMATCH' }
  );
  assert.throws(
    () => assertTenantScope({ auth, requestedWorkspaceId: 10, requestedProjectId: 999, ownedProjectIds: owned }),
    { code: 'TENANT_PROJECT_MISMATCH' }
  );
});

test('assertActingAsAllowed blocks expired sessions, privilege escalation, and sensitive endpoints', () => {
  const now = 1765450000000;
  const validActing = {
    user: { id: 9, role: 'member' },
    acting: { actor_id: 1, actor_role: 'admin', expires_at_ms: now + 60000 },
  };
  assert.equal(assertActingAsAllowed({ auth: validActing, routePath: '/crm/contacts', nowMs: now }).allowed, true);

  assert.throws(
    () => assertActingAsAllowed({ auth: validActing, routePath: '/billing/checkout', nowMs: now }),
    { code: 'ACTING_AS_RESTRICTED_ENDPOINT' }
  );
  assert.throws(
    () => assertActingAsAllowed({ auth: validActing, routePath: '/account/delete', nowMs: now }),
    { code: 'ACTING_AS_RESTRICTED_ENDPOINT' }
  );

  const escalation = {
    user: { id: 9, role: 'owner' },
    acting: { actor_id: 2, actor_role: 'member', expires_at_ms: now + 60000 },
  };
  assert.throws(
    () => assertActingAsAllowed({ auth: escalation, routePath: '/crm/contacts', nowMs: now }),
    { code: 'ACTING_AS_ESCALATION' }
  );

  const expired = {
    user: { id: 9, role: 'member' },
    acting: { actor_id: 1, actor_role: 'owner', expires_at_ms: now - 1000 },
  };
  assert.throws(
    () => assertActingAsAllowed({ auth: expired, routePath: '/crm/contacts', nowMs: now }),
    { code: 'ACTING_AS_EXPIRED' }
  );
});

test('authorizeFacilityPortalKey strictly isolates Volunteer Key from Elder Key surfaces', () => {
  const volKey = 'vol_beattyville_test_key_001';
  const elderKey = 'elder_beattyville_test_key_002';
  const volunteerKeyHash = crypto.createHash('sha256').update(volKey).digest('hex');
  const elderKeyHash = crypto.createHash('sha256').update(elderKey).digest('hex');

  assert.deepEqual(
    authorizeFacilityPortalKey({ presentedKey: volKey, volunteerKeyHash, elderKeyHash, action: 'view_assigned_cards' }),
    { ok: true, tier: 'volunteer' }
  );
  assert.deepEqual(
    authorizeFacilityPortalKey({ presentedKey: volKey, volunteerKeyHash, elderKeyHash, action: 'view_costs' }),
    { ok: false, code: 'FACILITY_VOLUNTEER_FORBIDDEN', tier: 'volunteer' }
  );
  assert.deepEqual(
    authorizeFacilityPortalKey({ presentedKey: volKey, volunteerKeyHash, elderKeyHash, action: 'view_inventory' }),
    { ok: false, code: 'FACILITY_VOLUNTEER_FORBIDDEN', tier: 'volunteer' }
  );
  assert.deepEqual(
    authorizeFacilityPortalKey({ presentedKey: elderKey, volunteerKeyHash, elderKeyHash, action: 'view_costs' }),
    { ok: true, tier: 'elder' }
  );
  assert.deepEqual(
    authorizeFacilityPortalKey({ presentedKey: 'wrong_key', volunteerKeyHash, elderKeyHash, action: 'view_assigned_cards' }),
    { ok: false, code: 'FACILITY_KEY_INVALID', tier: null }
  );
});
