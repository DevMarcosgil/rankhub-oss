import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  encryptTenantSecret,
  decryptTenantSecret,
  rotateTenantSecret,
} from '../src/security/vault-envelope.js';
import {
  validateMonetaryCents,
  computeVerifiedLineTotal,
  createIdempotencyGuard,
} from '../src/security/entitlements-and-billing-guard.js';

test('vault-envelope enforces AES-256-GCM AAD tenant isolation and zero-downtime key rotation', () => {
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);
  const keyring = new Map([['k1', k1], ['k2', k2]]);

  const env = encryptTenantSecret({
    plaintext: 'oauth_refresh_token_secret_abc',
    kid: 'k1',
    keyBuf: k1,
    workspaceId: 10,
    connector: 'google_calendar',
  });

  const dec = decryptTenantSecret({ envelope: env, keyring, workspaceId: 10, connector: 'google_calendar' });
  assert.equal(dec.plaintext, 'oauth_refresh_token_secret_abc');
  assert.equal(dec.kid, 'k1');

  assert.throws(
    () => decryptTenantSecret({ envelope: env, keyring, workspaceId: 11, connector: 'google_calendar' }),
    { code: 'VAULT_AUTH_FAILED' }
  );

  assert.throws(
    () => decryptTenantSecret({ envelope: env, keyring, workspaceId: 10, connector: 'stripe' }),
    { code: 'VAULT_AUTH_FAILED' }
  );

  const rot = rotateTenantSecret({ envelope: env, keyring, targetKid: 'k2', workspaceId: 10, connector: 'google_calendar' });
  assert.equal(rot.rotated, true);
  assert.ok(rot.envelope.startsWith('v1:k2:'));
  assert.equal(
    decryptTenantSecret({ envelope: rot.envelope, keyring, workspaceId: 10, connector: 'google_calendar' }).plaintext,
    'oauth_refresh_token_secret_abc'
  );
});

test('billing guards reject negative/overflow amounts and duplicate idempotent mutations', () => {
  assert.equal(validateMonetaryCents({ amountCents: 2500, currency: 'USD' }).ok, true);
  assert.equal(validateMonetaryCents({ amountCents: -100, currency: 'USD' }).code, 'BILLING_INVALID_AMOUNT');
  assert.equal(validateMonetaryCents({ amountCents: 100, currency: 'BTC' }).code, 'BILLING_INVALID_CURRENCY');

  const totals = computeVerifiedLineTotal(
    [{ quantity: 2, unit_cents: 15000 }, { quantity: 1, unit_cents: 5000 }],
    { taxBps: 600 }
  );
  assert.deepEqual(totals, { subtotalCents: 35000, taxCents: 2100, totalCents: 37100 });

  assert.throws(() => computeVerifiedLineTotal([{ quantity: -1, unit_cents: 1000 }]), { code: 'BILLING_INVALID_QTY' });

  const idem = createIdempotencyGuard();
  const c1 = idem.claim({ workspaceId: 10, scope: 'stripe_webhook', key: 'evt_123' });
  assert.equal(c1.claimed, true);
  idem.complete(c1.composite, { ok: true });

  const c2 = idem.claim({ workspaceId: 10, scope: 'stripe_webhook', key: 'evt_123' });
  assert.equal(c2.claimed, false);
  assert.equal(c2.code, 'IDEMPOTENCY_DUPLICATE');
});
